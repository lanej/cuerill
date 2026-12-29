import { CueBytes } from "./bytes.js";
import { arithmeticScalar, runArithmetic, scalarArithmeticOperand } from "./arithmetic-plan.js";
import type { ArithmeticStep } from "./arithmetic-plan.js";
import { compareNumeric, isNumeric, sameScalar } from "./numeric.js";
import { present } from "./ast.js";
import type { ComparisonOperator, Scalar, Span } from "./ast.js";
import type { Concrete } from "./concrete.js";
import { compileRegex, regexWork } from "./regex.js";
import type { RegexExpression } from "./regex.js";
import { satisfiesOrder, stringOrder, stringOrderWork } from "./ordering.js";
import type { Budget, OperandReference } from "./value.js";

export function equal(left: Concrete, right: Concrete, budget: Budget, span: Span, strictKind = false): boolean {
  budget.consume(span);
  if (left.kind === "scalar" && right.kind === "scalar") {
    // CUE v0.17 compares numeric kinds at corresponding list elements and struct fields.
    if (strictKind && left.type !== right.type) return false;

    return compareScalar("==", left.literal, right.literal, budget, span) === true;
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

type RegexOperator = "=~" | "!~";
type ScalarOperator = Exclude<ComparisonOperator, RegexOperator>;

export interface ArithmeticComparisonOperand {
  readonly kind: "arithmetic";
  readonly steps: readonly ArithmeticStep[];
  readonly span: Span;
}

export type ComparisonOperand = Scalar | OperandReference | ArithmeticComparisonOperand | undefined;
export type ComparisonTermPlan =
  | { readonly op: ScalarOperator; readonly right: ComparisonOperand; readonly span: Span }
  | {
      readonly op: RegexOperator;
      readonly expression: RegexExpression;
      readonly patternLength: number;
      readonly span: Span;
    };

export interface ComparisonPlan {
  readonly first: ComparisonOperand;
  readonly terms: readonly ComparisonTermPlan[];
}

export function scalarSource(value: ComparisonOperand): value is OperandReference {
  return typeof value === "object" && value !== null && "name" in value;
}

export function arithmeticSource(value: ComparisonOperand): value is ArithmeticComparisonOperand {
  return typeof value === "object" && value !== null && "steps" in value;
}

export function resolveComparisonOperand(
  operand: ComparisonOperand,
  read: (reference: OperandReference) => Scalar | undefined,
  budget: Budget,
): Scalar | undefined {
  if (arithmeticSource(operand)) {
    const result = runArithmetic(operand.steps, (source) => scalarArithmeticOperand(read(source)), budget);
    if (typeof result === "object" && "input" in result) return undefined;

    return arithmeticScalar(result, operand.span);
  }

  return scalarSource(operand) ? read(operand) : operand;
}

export function regexComparison(op: RegexOperator, pattern: string, span: Span, budget: Budget): ComparisonTermPlan {
  const { expression } = compileRegex(pattern, span, (units) => {
    budget.consume(span, units);
  });
  return { op, expression, patternLength: pattern.length, span };
}

function match(
  op: RegexOperator,
  regex: RegexExpression,
  patternLength: number,
  text: string,
  budget: Budget,
  span: Span,
): boolean {
  budget.consume(span, 1 + Math.ceil(text.length / 32) * Math.max(1, patternLength) + regexWork(regex, text));

  return regex.test(text) === (op === "=~");
}

export function compareScalar(
  op: ScalarOperator,
  a: Scalar,
  b: Scalar,
  budget: Budget,
  span: Span,
): boolean | undefined {
  if (a instanceof CueBytes && b instanceof CueBytes) {
    budget.consume(span, Math.ceil(Math.min(a.length, b.length) / 32));
    if (op === "==" || op === "!=") return (a.data === b.data) === (op === "==");

    return satisfiesOrder(op, a.data < b.data ? -1 : a.data > b.data ? 1 : 0);
  }

  if (op === "==" || op === "!=") {
    if (typeof a === "string" && typeof b === "string") {
      budget.consume(span, Math.ceil(Math.min(a.length, b.length) / 32));
    }

    return sameScalar(a, b) === (op === "==");
  }

  if (typeof a === "number" && typeof b === "number") return satisfiesOrder(op, a - b);
  if (isNumeric(a) && isNumeric(b)) return satisfiesOrder(op, compareNumeric(a, b));

  if (typeof a === "string" && typeof b === "string") {
    budget.consume(span, stringOrderWork(a, b));
    return satisfiesOrder(op, stringOrder(a, b));
  }

  return undefined;
}

export function runComparison(
  plan: ComparisonPlan,
  read: (reference: OperandReference) => Scalar | undefined,
  budget: Budget,
): boolean | undefined {
  let left = resolveComparisonOperand(plan.first, read, budget);
  let result: boolean | undefined;
  for (const term of plan.terms) {
    const { span } = term;
    budget.consume(span);
    if ("right" in term) {
      const right = resolveComparisonOperand(term.right, read, budget);
      result =
        left === undefined || right === undefined ? undefined : compareScalar(term.op, left, right, budget, span);
    } else {
      result =
        typeof left === "string" ? match(term.op, term.expression, term.patternLength, left, budget, span) : undefined;
    }

    left = result;
  }

  return result;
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

    if (left?.kind === "scalar" && right?.kind === "scalar") {
      return compareScalar(op, left.literal, right.literal, budget, span);
    }

    return left && right ? equal(left, right, budget, span) === (op === "==") : undefined;
  }

  if (left?.kind !== "scalar" || right?.kind !== "scalar") return undefined;

  const a = left.literal;
  const b = right.literal;
  if (op === "=~" || op === "!~") {
    if (typeof a !== "string" || typeof b !== "string") {
      return undefined;
    }

    const regex = compileRegex(b, span, (units) => {
      budget.consume(span, units);
    });
    return match(op, regex.expression, b.length, a, budget, span);
  }

  return compareScalar(op, a, b, budget, span);
}
