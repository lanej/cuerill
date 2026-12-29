import { CueBytes } from "./bytes.js";
import { arithmeticScalar, arithmeticSource, runArithmetic, scalarArithmeticOperand } from "./arithmetic-plan.js";
import type { ArithmeticInput } from "./arithmetic-plan.js";
import type { ArithmeticExpression } from "./arithmetic-plan.js";
import { compareNumeric, isNumeric, sameScalar } from "./numeric.js";
import { fail, present } from "./ast.js";
import type { ComparisonOperator, RegexOperator, Scalar, Span } from "./ast.js";
import type { Concrete } from "./concrete.js";
import { compileRegex, regexWork } from "./regex.js";
import type { RegexExpression } from "./regex.js";
import { isNestedScalarCall } from "./scalar-call.js";
import type { NestedScalarCall } from "./scalar-call.js";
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

type ScalarOperator = Exclude<ComparisonOperator, RegexOperator>;

export type CompositeOperand = Exclude<Concrete, { kind: "scalar" }>;
export type ComparisonValue = Scalar | CompositeOperand;
export type ComparisonOperand =
  | ComparisonValue
  | OperandReference
  | ArithmeticExpression
  | NestedScalarCall
  | undefined;
export type ComparisonReader = (reference: OperandReference, structural?: boolean) => ComparisonValue | undefined;

export type ComparisonCallReader = (call: NestedScalarCall) => Scalar | undefined;

export function compositeOperand(value: ComparisonValue | undefined): value is CompositeOperand {
  return typeof value === "object" && value !== null && "kind" in value;
}

export function equalityOperator(op: ComparisonOperator): boolean {
  return op === "==" || op === "!=";
}

export function matchOperator(op: ComparisonOperator): op is RegexOperator {
  return op === "=~" || op === "!~";
}
interface FixedRegexTerm {
  readonly op: RegexOperator;
  readonly expression: RegexExpression;
  readonly patternLength: number;
  readonly span: Span;
}

export type ComparisonTermPlan =
  | { readonly op: ComparisonOperator; readonly right: ComparisonOperand; readonly span: Span }
  | FixedRegexTerm;

export interface ComparisonPlan {
  readonly first: ComparisonOperand;
  readonly terms: readonly ComparisonTermPlan[];
  readonly structuralEquality?: true;
}

export function scalarSource(value: ComparisonOperand): value is OperandReference {
  return typeof value === "object" && value !== null && "name" in value;
}

export type ComparisonArithmeticReader = (source: OperandReference) => ArithmeticInput | undefined;

export function resolveComparisonOperand(
  operand: ComparisonOperand,
  read: ComparisonReader,
  budget: Budget,
  structural = false,
  readCall?: ComparisonCallReader,
  readArithmetic?: ComparisonArithmeticReader,
): ComparisonValue | undefined {
  if (isNestedScalarCall(operand)) {
    if (readCall === undefined) {
      fail("unsupported", "CUE scalar calls are unsupported in this comparison context", operand.span);
    }

    return readCall(operand);
  }

  if (arithmeticSource(operand)) {
    const result = runArithmetic(
      operand.steps,
      readArithmetic ??
        ((source) => {
          const value = read(source);
          return compositeOperand(value) ? undefined : scalarArithmeticOperand(value);
        }),
      budget,
      readCall === undefined ? undefined : (call) => scalarArithmeticOperand(readCall(call)),
    );
    if (typeof result === "object" && "input" in result) return undefined;

    return arithmeticScalar(result, operand.span);
  }

  return scalarSource(operand) ? read(operand, structural) : operand;
}

function patternText(pattern: string | CueBytes, span: Span, budget: Budget): string {
  if (typeof pattern === "string") return pattern;

  budget.consume(span, 1 + pattern.length);
  const text = pattern.toText();
  if (CueBytes.fromText(text).data !== pattern.data) fail("type", "A CUE match pattern must contain valid UTF-8", span);

  return text;
}

export function regexComparison(
  op: RegexOperator,
  pattern: string | CueBytes,
  span: Span,
  budget: Budget,
): FixedRegexTerm {
  // The native regex fast path also incurs work for parsing and compilation.
  budget.consume(span, 1 + pattern.length);
  const text = patternText(pattern, span, budget);
  const { expression } = compileRegex(text, span, (units) => {
    budget.consume(span, units);
  });

  return { op, expression, patternLength: text.length, span };
}

function matchWithPattern(
  op: RegexOperator,
  text: string,
  pattern: string | CueBytes,
  span: Span,
  budget: Budget,
): boolean {
  const { expression, patternLength } = regexComparison(op, pattern, span, budget);
  return match(op, expression, patternLength, text, budget, span);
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
  read: ComparisonReader,
  budget: Budget,
  readCall?: ComparisonCallReader,
  readArithmetic?: ComparisonArithmeticReader,
): boolean | undefined {
  const structural = plan.structuralEquality === true;
  let left = resolveComparisonOperand(plan.first, read, budget, structural, readCall, readArithmetic);
  let result: boolean | undefined;
  for (const term of plan.terms) {
    const { span } = term;
    budget.consume(span);
    if ("right" in term) {
      const right = resolveComparisonOperand(term.right, read, budget, structural, readCall, readArithmetic);
      if (left === undefined || right === undefined) {
        result = undefined;
      } else if (matchOperator(term.op)) {
        if (typeof left !== "string") fail("type", "A CUE match needs a string value", span);

        if (typeof right !== "string" && !(right instanceof CueBytes)) {
          fail("type", "A CUE match needs a string or byte pattern", span);
        }

        result = matchWithPattern(term.op, left, right, span, budget);
      } else if (compositeOperand(left) || compositeOperand(right)) {
        const same = compositeOperand(left) && compositeOperand(right) && equal(left, right, budget, span);
        result = structural ? same === (term.op === "==") : undefined;
      } else {
        result = compareScalar(term.op, left, right, budget, span);
      }
    } else if (left !== undefined) {
      if (typeof left !== "string") fail("type", "A CUE match needs a string value", span);

      result = match(term.op, term.expression, term.patternLength, left, budget, span);
    } else {
      result = undefined;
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
  if (matchOperator(op)) {
    return typeof a === "string" && (typeof b === "string" || b instanceof CueBytes)
      ? matchWithPattern(op, a, b, span, budget)
      : undefined;
  }

  return compareScalar(op, a, b, budget, span);
}
