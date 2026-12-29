import { CueBytes } from "./bytes.js";
import {
  arithmeticText,
  authoredNumber,
  calculate,
  calculateInteger,
  chargeArithmetic,
  exactNumber,
  negate,
} from "./arithmetic.js";
import type { ExactNumber } from "./arithmetic.js";
import { isNumeric, sameScalar } from "./numeric.js";
import { fail, limits } from "./ast.js";
import type { ArithmeticOperator, IntegerOperator, Scalar, Span } from "./ast.js";
import type { NestedScalarCall } from "./scalar-call.js";
import type { Atom, Budget, Constraint, OperandReference } from "./value.js";

export type ArithmeticValue = ExactNumber | string | CueBytes;
export type ArithmeticInput = ArithmeticValue | { readonly input: "number" | "string" | "bytes" };

export type ArithmeticStep =
  | { readonly kind: "literal"; readonly value: ArithmeticValue; readonly span: Span }
  | { readonly kind: "read"; readonly reference: OperandReference; readonly span: Span }
  | { readonly kind: "call"; readonly call: NestedScalarCall; readonly span: Span }
  | { readonly kind: "sign"; readonly op: "+" | "-"; readonly span: Span }
  | { readonly kind: "binary"; readonly op: ArithmeticOperator | IntegerOperator; readonly span: Span };

export interface ArithmeticExpression {
  readonly kind: "arithmetic";
  readonly steps: readonly ArithmeticStep[];
  readonly span: Span;
}

export function arithmeticSource(value: unknown): value is ArithmeticExpression {
  return typeof value === "object" && value !== null && "steps" in value;
}

export function arithmeticOperand(literal: Constraint | undefined): ArithmeticValue | undefined {
  if (literal?.labelTerms !== undefined) return undefined;

  if (isNumeric(literal?.literal)) {
    return exactNumber(literal.literal, literal.type === "float", literal.numberText);
  }

  return typeof literal?.literal === "string" || literal?.literal instanceof CueBytes ? literal.literal : undefined;
}

export function scalarArithmeticOperand(value: Scalar | undefined, numberText?: string): ArithmeticValue | undefined {
  if (isNumeric(value)) return exactNumber(value, typeof value !== "bigint" && !Number.isInteger(value), numberText);

  return typeof value === "string" || value instanceof CueBytes ? value : undefined;
}

export function arithmeticScalar(result: ArithmeticValue | undefined, span: Span): Scalar | undefined {
  return typeof result === "object" && !(result instanceof CueBytes) ? authoredNumber(result) : result;
}

export function concreteArithmeticOperand(
  candidates: readonly Atom[],
  budget: Budget,
  span: Span,
  numberText?: (atom: Constraint) => string | null | undefined,
): ArithmeticValue | undefined {
  const first = candidates[0];
  if (first?.kind !== "scalar" || first.labelTerms !== undefined) return undefined;

  const literal = first.literal;
  if (typeof literal !== "string" && !(literal instanceof CueBytes) && !isNumeric(literal)) return undefined;

  let sameSpelling = true;
  for (const atom of candidates) {
    budget.consume(span, typeof literal === "string" || literal instanceof CueBytes ? 1 + Math.ceil(literal.length / 32) : 1);
    if (
      atom.kind !== "scalar" ||
      atom.labelTerms !== undefined ||
      atom.type !== first.type ||
      !sameScalar(atom.literal, literal)
    ) {
      return undefined;
    }

    sameSpelling &&= atom.numberText === first.numberText;
  }

  if (!sameSpelling) return arithmeticOperand({ ...first, numberText: null });

  const spelling = numberText?.(first);
  return arithmeticOperand(spelling === undefined ? first : { ...first, numberText: spelling });
}

export function arithmeticIndexKey(value: ArithmeticInput | undefined): string | number | undefined {
  if (typeof value === "string") return value;

  if (value === undefined || value instanceof CueBytes || "input" in value || value.float) return undefined;

  const index = authoredNumber(value);
  return typeof index === "number" && Number.isSafeInteger(index) && index >= 0 ? index : undefined;
}

export function integerArithmeticCount(value: ArithmeticInput | undefined, span: Span): number | undefined {
  if (typeof value !== "object" || value instanceof CueBytes || "input" in value || value.float) return undefined;

  const count = authoredNumber(value);
  if (typeof count === "bigint") fail("unsupported", "CUE standard-library count exceeds the supported JavaScript range", span);

  return typeof count === "number" && Number.isSafeInteger(count) ? count : undefined;
}

export function arithmeticResult(result: ArithmeticValue, span: Span): Constraint {
  const sources = [span];
  if (typeof result === "string") return { kind: "scalar", type: "string", literal: result, sources };
  if (result instanceof CueBytes) return { kind: "scalar", type: "bytes", literal: result, sources };

  const literal = authoredNumber(result);
  const numberText = arithmeticText(result);

  return {
    kind: "scalar",
    type: result.float ? "float" : "int",
    literal,
    sources,
    ...(result.float || numberText !== String(literal) ? { numberText } : {}),
  };
}

export function applyArithmetic(
  op: ArithmeticOperator | IntegerOperator,
  left: ArithmeticValue | undefined,
  right: ArithmeticValue | undefined,
  span: Span,
  budget: Budget,
): ArithmeticValue | undefined {
  if (op === "+" && typeof left === "string" && typeof right === "string") {
    const length = left.length + right.length;
    budget.consume(span, Math.ceil(length / 32));
    if (length > limits.string) fail("limit", "CUE concatenation exceeds the string limit", span);

    return left + right;
  }

  if (left instanceof CueBytes || right instanceof CueBytes) {
    if (op === "+" && left instanceof CueBytes && right instanceof CueBytes) {
      const length = left.length + right.length;
      budget.consume(span, Math.ceil(length / 32));
      if (length > limits.string) fail("limit", "CUE byte concatenation exceeds the byte limit", span);

      return new CueBytes(left.data + right.data);
    }

    const bytes = left instanceof CueBytes ? left : right;
    const count = left instanceof CueBytes ? right : left;
    if (op !== "*" || !(bytes instanceof CueBytes) || typeof count !== "object" ||
        count instanceof CueBytes || count.float) {
      return undefined;
    }

    const value = authoredNumber(count);
    if (typeof value !== "number" && typeof value !== "bigint") return undefined;

    const repeats = BigInt(value);
    if (repeats < 0n) return undefined;

    const size = BigInt(bytes.length) * repeats;
    if (size > BigInt(limits.string)) fail("limit", "CUE byte repetition exceeds the byte limit", span);

    budget.consume(span, 1 + Math.ceil(Number(size) / 32));
    return new CueBytes(bytes.length === 0 ? "" : bytes.data.repeat(Number(repeats)));
  }

  if (op === "*") {
    if (typeof left === "string") rejectStringRepetition(right, span);
    else if (typeof right === "string") rejectStringRepetition(left, span);
  }

  if (typeof left !== "object" || typeof right !== "object") return undefined;

  const integer = op === "div" || op === "mod" || op === "quo" || op === "rem";
  chargeArithmetic(left, right, integer || op === "/", span, budget);

  return integer ? calculateInteger(op, left, right, span) : calculate(op, left, right, span);
}

function dynamic(input: ArithmeticInput): input is { readonly input: "number" | "string" | "bytes" } {
  return typeof input === "object" && "input" in input;
}

function rejectStringRepetition(count: ArithmeticInput | undefined, span: Span): void {
  if (typeof count === "object" && !(count instanceof CueBytes) && (dynamic(count) || (!count.float && count.coefficient >= 0n))) {
    fail("unsupported", "CUE string repetition through multiplication is unsupported", span);
  }
}

function inputType(input: ArithmeticInput): "number" | "string" | "bytes" {
  if (dynamic(input)) return input.input;
  if (input instanceof CueBytes) return "bytes";

  return typeof input === "string" ? "string" : "number";
}

export const incompleteArithmetic = Symbol("incomplete CUE arithmetic");
export const invalidArithmeticOperand = Symbol("invalid CUE arithmetic operand");

interface IncompleteArithmeticValue {
  readonly pendingKind: Constraint["type"];
}

export type FinalArithmeticInput =
  | ArithmeticInput
  | IncompleteArithmeticValue
  | typeof incompleteArithmetic
  | typeof invalidArithmeticOperand;

function incomplete(input: FinalArithmeticInput | undefined): input is typeof incompleteArithmetic | IncompleteArithmeticValue {
  return input === incompleteArithmetic || (typeof input === "object" && "pendingKind" in input);
}

function rejectsInteger(input: FinalArithmeticInput): boolean {
  if (input === incompleteArithmetic) return false;

  if (typeof input === "object" && "pendingKind" in input) {
    return input.pendingKind !== "int" && input.pendingKind !== "number" && input.pendingKind !== "any";
  }

  if (input === invalidArithmeticOperand || typeof input === "string" || input instanceof CueBytes) return true;

  return dynamic(input) ? input.input !== "number" : input.float;
}

export function runArithmetic(
  plan: readonly ArithmeticStep[],
  read: (reference: OperandReference) => ArithmeticInput | undefined,
  budget: Budget,
  call?: (invocation: NestedScalarCall) => ArithmeticInput | undefined,
): ArithmeticInput | undefined {
  const result = runArithmeticSteps(plan, read, budget, false, call);

  return typeof result === "symbol" || incomplete(result) ? undefined : result;
}

export function runFinalArithmetic(
  plan: readonly ArithmeticStep[],
  read: (reference: OperandReference) => FinalArithmeticInput | undefined,
  budget: Budget,
  call?: (invocation: NestedScalarCall) => FinalArithmeticInput | undefined,
): ArithmeticInput | typeof incompleteArithmetic | undefined {
  const result = runArithmeticSteps(plan, read, budget, true, call);

  if (result === invalidArithmeticOperand) return undefined;

  return incomplete(result) ? incompleteArithmetic : result;
}

function runArithmeticSteps(
  plan: readonly ArithmeticStep[],
  read: (reference: OperandReference) => FinalArithmeticInput | undefined,
  budget: Budget,
  final: boolean,
  call: ((invocation: NestedScalarCall) => FinalArithmeticInput | undefined) | undefined,
): FinalArithmeticInput | undefined {
  const stack: (FinalArithmeticInput | undefined)[] = [];
  for (const step of plan) {
    budget.consume(step.span);
    switch (step.kind) {
      case "read":
        stack.push(read(step.reference));
        break;
      case "call":
        if (call === undefined) fail("unsupported", "CUE scalar calls are unsupported in this arithmetic context", step.span);

        stack.push(call(step.call));
        break;
      case "literal":
        stack.push(step.value);
        break;
      case "sign": {
        const operand = stack.pop();
        let result: FinalArithmeticInput | undefined;
        if (incomplete(operand)) {
          if (operand === incompleteArithmetic ||
            operand.pendingKind === "int" || operand.pendingKind === "float" ||
            operand.pendingKind === "number" || operand.pendingKind === "any") {
            result = operand;
          }
        } else if (operand === undefined || operand === invalidArithmeticOperand || inputType(operand) !== "number") {
          if (!final) return undefined;
        } else {
          result = typeof operand === "object" && !(operand instanceof CueBytes) && !dynamic(operand) && step.op === "-"
            ? negate(operand)
            : operand;
        }

        stack.push(result);
        break;
      }
      case "binary": {
        const right = stack.pop();
        const left = stack.pop();

        // A definite failure of either subexpression dominates an incomplete operand in Final.
        if (left === undefined || right === undefined) {
          if (!final) return undefined;

          stack.push(undefined);
        } else if (incomplete(left) || incomplete(right)) {
          const integer = step.op === "div" || step.op === "mod" || step.op === "quo" || step.op === "rem";
          const kindsKnown = left !== incompleteArithmetic && right !== incompleteArithmetic;
          const invalid = integer && kindsKnown && (rejectsInteger(left) || rejectsInteger(right));
          stack.push(invalid ? undefined : incompleteArithmetic);
        } else if (left === invalidArithmeticOperand || right === invalidArithmeticOperand) {
          stack.push(undefined);
        } else if (dynamic(left) || dynamic(right)) {
          const type = inputType(left);
          const rightType = inputType(right);
          if (step.op === "*" && (type === "string" || rightType === "string") && type !== rightType) {
            rejectStringRepetition(type === "number" ? left : right, step.span);
          }

          if (step.op === "*" &&
              ((type === "bytes" && rightType === "number") || (type === "number" && rightType === "bytes"))) {
            stack.push({ input: "bytes" });
          } else {
            if (type !== rightType || (type !== "number" && step.op !== "+")) return undefined;

            stack.push({ input: type });
          }
        } else {
          const result = applyArithmetic(step.op, left, right, step.span, budget);
          if (result === undefined && !final) return undefined;

          stack.push(result);
        }

        break;
      }
    }
  }

  return stack.pop();
}
