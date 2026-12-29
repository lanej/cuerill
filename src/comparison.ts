import { fail, limits, present } from "./ast.js";
import type { ComparisonOperator, Scalar, Span } from "./ast.js";
import { compileRegex } from "./regex.js";
import { operandBranches } from "./value.js";
import type { Budget, Choice, Constraint } from "./value.js";

type Concrete =
  | (Constraint & { readonly literal: Scalar })
  | { readonly kind: "list"; readonly items: readonly Concrete[] }
  | { readonly kind: "struct"; readonly fields: ReadonlyMap<string, Concrete> };

export function comparable(value: Choice, budget: Budget, span: Span, depth = 0): Concrete | undefined {
  budget.consume(span);
  if (depth > limits.depth) {
    fail("limit", "CUE comparison nesting limit exceeded", span);
  }

  const branches = operandBranches(value);
  const atom = branches[0];
  if (!atom) {
    return undefined;
  }

  if (atom.kind === "scalar" && "literal" in atom) {
    for (const branch of branches) {
      const textUnits = branch.kind === "scalar" && typeof branch.literal === "string" ? branch.literal.length : 0;
      budget.consume(span, 1 + Math.ceil(textUnits / 32));
      if (branch.kind !== "scalar" || branch.type !== atom.type || branch.literal !== atom.literal) {
        fail("unsupported", "A CUE comparison operand must resolve to a single concrete value", span);
      }
    }

    return { ...atom, literal: atom.literal };
  }

  if (branches.length > 1 || atom.kind === "scalar") {
    fail("unsupported", "A CUE comparison operand must resolve to a single concrete value", span);
  }

  if (atom.kind === "list") {
    const items: Concrete[] = [];
    for (const item of atom.prefix) {
      const entry = comparable(item, budget, present(item.sources[0]), depth + 1);
      if (!entry) {
        return undefined;
      }

      items.push(entry);
    }

    return { kind: "list", items };
  }

  const fields = new Map<string, Concrete>();
  for (const [label, field] of atom.fields) {
    budget.consume(span, 1 + Math.ceil(label.length / 32));
    if (field.presence === "optional") {
      continue;
    }

    const fieldSpan = present(field.value.sources[0]);
    if (field.presence === "required" || field.references !== undefined) {
      fail("unsupported", "A CUE comparison operand requires all regular field values", fieldSpan);
    }

    const entry = comparable(field.value, budget, fieldSpan, depth + 1);
    if (!entry) {
      return undefined;
    }

    fields.set(label, entry);
  }

  return { kind: "struct", fields };
}

function equal(left: Concrete, right: Concrete, budget: Budget, span: Span, nested = false): boolean {
  budget.consume(span);
  if (left.kind === "scalar" && right.kind === "scalar") {
    // CUE v0.17 compares numeric kinds at corresponding list elements and struct fields.
    return left.literal === right.literal && (!nested || left.type === right.type);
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

function stringOrder(left: string, right: string): number {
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

    const regex = compileRegex(b, span);
    budget.consume(span, 1 + Math.ceil(a.length / 32) * Math.max(1, b.length));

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
