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
import type { Atom, Budget, Constraint, OperandReference } from "./value.js";

export type ArithmeticValue = ExactNumber | string;
export type ArithmeticInput = ArithmeticValue | { readonly input: "number" | "string" };

export type ArithmeticStep =
  | { readonly kind: "literal"; readonly value: ArithmeticValue; readonly span: Span }
  | { readonly kind: "read"; readonly reference: OperandReference; readonly span: Span }
  | { readonly kind: "sign"; readonly op: "+" | "-"; readonly span: Span }
  | { readonly kind: "binary"; readonly op: ArithmeticOperator | IntegerOperator; readonly span: Span };

export function arithmeticOperand(literal: Constraint | undefined): ArithmeticValue | undefined {
  if (literal?.labelTerms !== undefined) return undefined;

  if (isNumeric(literal?.literal)) {
    return exactNumber(literal.literal, literal.type === "float", literal.numberText);
  }

  return typeof literal?.literal === "string" ? literal.literal : undefined;
}

export function scalarArithmeticOperand(value: Scalar | undefined): ArithmeticValue | undefined {
  if (isNumeric(value)) return exactNumber(value, typeof value !== "bigint" && !Number.isInteger(value), undefined);

  return typeof value === "string" ? value : undefined;
}

export function arithmeticScalar(result: ArithmeticValue | undefined, span: Span): Scalar | undefined {
  return typeof result === "object" ? authoredNumber(result) : result;
}

export function concreteArithmeticOperand(
  candidates: readonly Atom[],
  budget: Budget,
  span: Span,
): ArithmeticValue | undefined {
  const first = candidates[0];
  if (first?.kind !== "scalar" || first.labelTerms !== undefined) return undefined;

  const literal = first.literal;
  if (typeof literal !== "string" && !isNumeric(literal)) return undefined;

  let sameSpelling = true;
  for (const atom of candidates) {
    budget.consume(span, typeof literal === "string" ? 1 + Math.ceil(literal.length / 32) : 1);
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

  return arithmeticOperand(sameSpelling ? first : { ...first, numberText: null });
}

export function arithmeticIndexKey(value: ArithmeticInput | undefined): string | number | undefined {
  if (typeof value === "string") return value;

  if (value === undefined || "input" in value || value.float) return undefined;

  const index = authoredNumber(value);
  return typeof index === "number" && Number.isSafeInteger(index) && index >= 0 ? index : undefined;
}

export function arithmeticResult(result: ArithmeticValue, span: Span): Constraint {
  const sources = [span];
  if (typeof result === "string") return { kind: "scalar", type: "string", literal: result, sources };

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

  if (op === "*") {
    if (typeof left === "string") rejectStringRepetition(right, span);
    else if (typeof right === "string") rejectStringRepetition(left, span);
  }

  if (typeof left !== "object" || typeof right !== "object") return undefined;

  const integer = op === "div" || op === "mod" || op === "quo" || op === "rem";
  chargeArithmetic(left, right, integer || op === "/", span, budget);

  return integer ? calculateInteger(op, left, right, span) : calculate(op, left, right, span);
}

function dynamic(input: ArithmeticInput): input is { readonly input: "number" | "string" } {
  return typeof input === "object" && "input" in input;
}

function rejectStringRepetition(count: ArithmeticInput | undefined, span: Span): void {
  if (typeof count === "object" && (dynamic(count) || (!count.float && count.coefficient >= 0n))) {
    fail("unsupported", "CUE string repetition through multiplication is unsupported", span);
  }
}

function inputType(input: ArithmeticInput): "number" | "string" {
  if (dynamic(input)) return input.input;

  return typeof input === "string" ? "string" : "number";
}

export const incompleteArithmetic = Symbol("incomplete CUE arithmetic");
export const invalidArithmeticOperand = Symbol("invalid CUE arithmetic operand");

type FinalArithmeticInput = ArithmeticInput | typeof incompleteArithmetic | typeof invalidArithmeticOperand;

export function runArithmetic(
  plan: readonly ArithmeticStep[],
  read: (reference: OperandReference) => ArithmeticInput | undefined,
  budget: Budget,
): ArithmeticInput | undefined {
  const result = runArithmeticSteps(plan, read, budget, false);

  return typeof result === "symbol" ? undefined : result;
}

export function runFinalArithmetic(
  plan: readonly ArithmeticStep[],
  read: (reference: OperandReference) => FinalArithmeticInput | undefined,
  budget: Budget,
): ArithmeticInput | typeof incompleteArithmetic | undefined {
  const result = runArithmeticSteps(plan, read, budget, true);

  return result === invalidArithmeticOperand ? undefined : result;
}

function runArithmeticSteps(
  plan: readonly ArithmeticStep[],
  read: (reference: OperandReference) => FinalArithmeticInput | undefined,
  budget: Budget,
  final: boolean,
): FinalArithmeticInput | undefined {
  const stack: (FinalArithmeticInput | undefined)[] = [];
  for (const step of plan) {
    budget.consume(step.span);
    switch (step.kind) {
      case "read":
        stack.push(read(step.reference));
        break;
      case "literal":
        stack.push(step.value);
        break;
      case "sign": {
        const operand = stack.pop();
        let result: FinalArithmeticInput | undefined;
        if (operand === incompleteArithmetic) {
          result = operand;
        } else if (operand === undefined || operand === invalidArithmeticOperand || inputType(operand) !== "number") {
          if (!final) return undefined;
        } else {
          result = typeof operand === "object" && !dynamic(operand) && step.op === "-" ? negate(operand) : operand;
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
        } else if (left === incompleteArithmetic || right === incompleteArithmetic) {
          stack.push(incompleteArithmetic);
        } else if (left === invalidArithmeticOperand || right === invalidArithmeticOperand) {
          stack.push(undefined);
        } else if (dynamic(left) || dynamic(right)) {
          const type = inputType(left);
          const rightType = inputType(right);
          if (step.op === "*" && type !== rightType) {
            rejectStringRepetition(type === "number" ? left : right, step.span);
          }

          if (type !== rightType || (type === "string" && step.op !== "+")) return undefined;

          stack.push({ input: type });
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
