import { CueBytes } from "./bytes.js";
import { isNumeric, negateNumeric } from "./numeric.js";
import { fail, limits, present } from "./ast.js";
import type { Bound, Expr, Scalar, Span } from "./ast.js";
import { compareScalar } from "./comparison.js";
import { combineLogical } from "./predicate.js";
import type { Budget, Choice } from "./value.js";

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
  const values = new Map<Scalar, Literal>();
  const add = (member: Literal): void => {
    values.set(member.value, member);
    if (values.size > limits.alternatives) fail("limit", "Too many CUE conditional field alternatives", member.span);
  };
  const collect = (term: Expr): boolean => {
    budget.consume(term.span);
    if (term.kind === "or") return term.values.every(collect);

    const value = term.kind === "default" ? term.value : term;
    if (value.kind === "primitive" && value.type === "bool") {
      add({ kind: "literal", value: false, span: value.span });
      add({ kind: "literal", value: true, span: value.span });

      return true;
    }

    const member = literal(value);
    if (member === undefined || member.value instanceof CueBytes) return false;

    add(member);

    return true;
  };

  return collect(expr) && values.size > 0 ? [...values.values()] : undefined;
}

interface Guard {
  readonly names: ReadonlySet<string>;
  test(values: ReadonlyMap<string, Scalar>): boolean | undefined;
}

function fieldName(expr: Expr): string | undefined {
  return expr.kind === "reference" && expr.selectors === undefined ? expr.name : undefined;
}

type LabelPart = string | { readonly name: string };

export interface FiniteLabel {
  readonly names: ReadonlySet<string>;
  readonly parts: readonly LabelPart[];
}

export function finiteLabel(expr: Expr, budget: Budget): FiniteLabel | undefined {
  const names = new Set<string>();
  const parts: LabelPart[] = [];
  const collect = (value: Expr, depth: number): boolean => {
    budget.consume(value.span);
    if (depth > limits.depth) fail("limit", "CUE dynamic label nesting limit exceeded", value.span);

    const name = fieldName(value);
    if (name !== undefined) {
      names.add(name);
      parts.push({ name });
      return true;
    }

    if (value.kind === "literal" && typeof value.value === "string") {
      parts.push(value.value);
      return true;
    }

    if (value.kind === "interpolation") {
      return value.parts.every((part) => {
        if (typeof part !== "string") return collect(part, depth + 1);

        budget.consume(value.span);
        parts.push(part);
        return true;
      });
    }

    return (
      value.kind === "arithmetic" &&
      collect(value.first, depth + 1) &&
      value.terms.every((term) => term.op === "+" && collect(term.value, depth + 1))
    );
  };

  return collect(expr, 0) ? { names, parts } : undefined;
}

export function stringLabelDomain(domain: Choice, budget: Budget): readonly Literal[] | undefined {
  const variants = new Map<string, Literal>();
  for (const member of domain.branches) {
    const span = present(member.sources[0]);
    budget.consume(span);
    if (member.kind !== "scalar" || typeof member.literal !== "string") return undefined;

    variants.set(member.literal, { kind: "literal", value: member.literal, span });
  }

  return variants.size > 0 ? [...variants.values()] : undefined;
}

export function conditionalGuard(expr: Expr, budget: Budget): Guard | undefined {
  budget.consume(expr.span);
  const name = fieldName(expr);
  if (name !== undefined) {
    return {
      names: new Set([name]),
      test: (values) => {
        const value = values.get(name);

        return typeof value === "boolean" ? value : undefined;
      },
    };
  }

  if (expr.kind === "literal" && typeof expr.value === "boolean") {
    const value = expr.value;

    return { names: new Set(), test: () => value };
  }

  if (expr.kind === "not") {
    const inner = conditionalGuard(expr.value, budget);
    if (inner === undefined) return undefined;

    return {
      names: inner.names,
      test: (values) => {
        budget.consume(expr.span);
        const result = inner.test(values);

        return result === undefined ? undefined : !result;
      },
    };
  }

  if (expr.kind === "comparison" && expr.terms.length === 1) {
    const { op, value: right } = present(expr.terms[0]);
    if (op !== "==" && op !== "!=") return undefined;

    const leftName = fieldName(expr.first);
    const rightName = fieldName(right);
    const leftLiteral = leftName === undefined ? literal(expr.first) : undefined;
    const rightLiteral = rightName === undefined ? literal(right) : undefined;
    if ((leftName === undefined && leftLiteral === undefined) || (rightName === undefined && rightLiteral === undefined)) {
      return undefined;
    }

    const names = new Set<string>();
    if (leftName !== undefined) names.add(leftName);

    if (rightName !== undefined) names.add(rightName);

    return {
      names,
      test: (values) => {
        budget.consume(expr.span);
        const a = leftName === undefined ? leftLiteral?.value : values.get(leftName);
        const b = rightName === undefined ? rightLiteral?.value : values.get(rightName);

        return a === undefined || b === undefined ? undefined : compareScalar(op, a, b, budget, expr.span);
      },
    };
  }

  if (expr.kind === "logicalAnd" || expr.kind === "logicalOr") {
    const kind = expr.kind;
    const terms: Guard[] = [];
    const names = new Set<string>();
    for (const value of expr.values) {
      const term = conditionalGuard(value, budget);
      if (term === undefined) return undefined;

      for (const name of term.names) {
        budget.consume(value.span);
        names.add(name);
      }

      terms.push(term);
    }

    const [first, ...rest] = terms;
    if (first === undefined) return undefined;

    return {
      names,
      test: (values) => {
        budget.consume(expr.span);
        let result = first.test(values);
        for (const term of rest) {
          result = combineLogical(kind, result, term.test(values));
        }

        return result;
      },
    };
  }

  return undefined;
}

type GuardField = Extract<Expr, { kind: "reference" }>;
type OrderOperand = GuardField | Literal;

export type PartitionTest =
  | { readonly kind: "boolean"; readonly field: GuardField }
  | {
      readonly kind: "ordered";
      readonly field: GuardField;
      readonly op: Bound;
      readonly bound: OrderOperand;
      readonly span: Span;
    };

export type GuardPartition = (outcomes: readonly boolean[]) => boolean;

export const oppositeBound = { ">": "<=", ">=": "<", "<": ">=", "<=": ">" } as const;
export const reverseBound = { ">": "<", ">=": "<=", "<": ">", "<=": ">=" } as const;

function guardOperand(expr: Expr): OrderOperand | undefined {
  if (expr.kind === "reference" && expr.selectors === undefined) return expr;

  if (expr.kind === "literal" && (isNumeric(expr.value) || typeof expr.value === "string")) return expr;

  if (expr.kind === "sign" && expr.value.kind === "literal" && isNumeric(expr.value.value)) {
    const value = expr.op === "-" ? negateNumeric(expr.value.value) : expr.value.value;
    return { kind: "literal", value, span: expr.span };
  }

  return undefined;
}

export function partitionGuard(expr: Expr, tests: PartitionTest[], budget: Budget): GuardPartition | undefined {
  budget.consume(expr.span);
  if (expr.kind === "literal" && typeof expr.value === "boolean") {
    const value = expr.value;

    return () => {
      budget.consume(expr.span);
      return value;
    };
  }

  if (expr.kind === "not") {
    const inner = partitionGuard(expr.value, tests, budget);
    if (inner === undefined) return undefined;

    return (outcomes) => {
      budget.consume(expr.span);
      return !inner(outcomes);
    };
  }

  if (expr.kind === "logicalAnd" || expr.kind === "logicalOr") {
    const parts: GuardPartition[] = [];
    for (const operand of expr.values) {
      const part = partitionGuard(operand, tests, budget);
      if (part === undefined) return undefined;

      parts.push(part);
    }

    const conjunction = expr.kind === "logicalAnd";

    return (outcomes) => {
      budget.consume(expr.span, 1 + parts.length);
      return conjunction ? parts.every((part) => part(outcomes)) : parts.some((part) => part(outcomes));
    };
  }

  const index = tests.length;
  if (expr.kind === "reference" && expr.selectors === undefined) {
    tests.push({ kind: "boolean", field: expr });
  } else if (expr.kind === "comparison" && expr.terms.length === 1) {
    const term = expr.terms[0];
    if (term === undefined || term.op === "==" || term.op === "!=" || term.op === "=~" || term.op === "!~") {
      return undefined;
    }

    const left = guardOperand(expr.first);
    const right = guardOperand(term.value);
    if (left === undefined || right === undefined) return undefined;

    // Put sibling bounds in one direction so synthetic constraints cannot form cycles.
    if (left.kind === "reference" && (right.kind === "literal" || left.name < right.name)) {
      tests.push({ kind: "ordered", field: left, op: term.op, bound: right, span: term.span });
    } else if (right.kind === "reference" && (left.kind === "literal" || right.name < left.name)) {
      tests.push({ kind: "ordered", field: right, op: reverseBound[term.op], bound: left, span: term.span });
    } else {
      return undefined;
    }
  } else {
    return undefined;
  }

  return (outcomes) => outcomes[index] === true;
}
