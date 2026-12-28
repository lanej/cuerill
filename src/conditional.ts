import { isNumeric, negateNumeric } from "./numeric.js";
import { fail, limits, present } from "./ast.js";
import type { Expr, Scalar } from "./ast.js";
import { compareScalar } from "./comparison.js";
import { combineLogical } from "./predicate.js";
import type { Budget } from "./value.js";

type Literal = Extract<Expr, { kind: "literal" }>;

function literal(expr: Expr): Literal | undefined {
  if (expr.kind === "literal" && expr.decimal !== true) return expr;

  if (
    expr.kind === "sign" &&
    expr.value.kind === "literal" &&
    isNumeric(expr.value.value) &&
    expr.value.decimal !== true
  ) {
    return { kind: "literal", value: expr.op === "-" ? negateNumeric(expr.value.value) : expr.value.value, span: expr.span };
  }

  return undefined;
}

export function conditionalDomain(expr: Expr, budget: Budget): readonly Literal[] | undefined {
  if (expr.kind === "primitive" && expr.type === "bool") {
    return [false, true].map((value) => ({ kind: "literal", value, span: expr.span }));
  }

  const values = new Map<Scalar, Literal>();
  const collect = (term: Expr): boolean => {
    budget.consume(term.span);
    if (term.kind === "or") return term.values.every(collect);

    const member = literal(term.kind === "default" ? term.value : term);
    if (member === undefined) return false;

    values.set(member.value, member);
    if (values.size > limits.alternatives) fail("limit", "Too many CUE conditional field alternatives", term.span);

    return true;
  };
  return collect(expr) && values.size > 1 ? [...values.values()] : undefined;
}

interface Guard {
  readonly name: string;
  test(value: Scalar): boolean | undefined;
}

function fieldName(expr: Expr): string | undefined {
  return expr.kind === "reference" && expr.selectors === undefined ? expr.name : undefined;
}

export function conditionalGuard(expr: Expr, budget: Budget): Guard | undefined {
  budget.consume(expr.span);
  const name = fieldName(expr);
  if (name !== undefined) {
    return { name, test: (value) => (typeof value === "boolean" ? value : undefined) };
  }

  if (expr.kind === "not") {
    const inner = conditionalGuard(expr.value, budget);
    if (inner === undefined) return undefined;

    return {
      name: inner.name,
      test: (value) => {
        budget.consume(expr.span);
        const result = inner.test(value);
        return result === undefined ? undefined : !result;
      },
    };
  }

  if (expr.kind === "comparison" && expr.terms.length === 1) {
    const { op, value: right } = present(expr.terms[0]);
    if (op !== "==" && op !== "!=") return undefined;

    const leftName = fieldName(expr.first);
    const reference = leftName ?? fieldName(right);
    const operand = literal(leftName === undefined ? expr.first : right);
    if (reference === undefined || operand === undefined) return undefined;

    return {
      name: reference,
      test: (value) => {
        budget.consume(expr.span);
        return compareScalar(op, value, operand.value, budget, expr.span);
      },
    };
  }

  if (expr.kind === "logicalAnd" || expr.kind === "logicalOr") {
    const kind = expr.kind;
    const terms: Guard[] = [];
    for (const value of expr.values) {
      const term = conditionalGuard(value, budget);
      if (term === undefined || (terms[0] && terms[0].name !== term.name)) return undefined;

      terms.push(term);
    }

    const [first, ...rest] = terms;
    if (first === undefined) return undefined;

    return {
      name: first.name,
      test: (value) => {
        budget.consume(expr.span);
        let result = first.test(value);
        for (const term of rest) {
          result = combineLogical(kind, result, term.test(value));
        }

        return result;
      },
    };
  }

  return undefined;
}
