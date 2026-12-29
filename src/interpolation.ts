import { arithmeticResult } from "./arithmetic-plan.js";
import type { ArithmeticExpression, ArithmeticValue } from "./arithmetic-plan.js";
import { CueBytes } from "./bytes.js";
import { fail, limits } from "./ast.js";
import type { Scalar, Span } from "./ast.js";
import { isNumeric, parseNumeric } from "./numeric.js";
import type { NestedScalarCall } from "./scalar-call.js";
import type { Budget, Constraint, OperandReference } from "./value.js";

export const invalidInterpolationValue = Symbol("unrenderable CUE interpolation value");

export type InterpolationPart =
  | string
  | ArithmeticExpression
  | NestedScalarCall
  | OperandReference
  | typeof invalidInterpolationValue
  | undefined;

export function interpolationScalar(value: Scalar | undefined, span: Span): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (value instanceof CueBytes) return value.toText();

  if (typeof value !== "number" || Number.isInteger(value)) return String(value);

  // The host supplies the same shortest decimal token as JSON.stringify.
  const magnitude = parseNumeric(String(Math.abs(value)), span).numberText;
  return magnitude === undefined ? String(value) : (value < 0 ? "-" : "") + magnitude;
}

export function literalInterpolation(
  operand: Constraint | undefined,
  span: Span,
  externalNumber = false,
): string | undefined {
  if (!operand) return undefined;

  const value = operand.literal;
  if (isNumeric(value)) {
    if (typeof operand.numberText === "string") return operand.numberText;

    if (!externalNumber && (operand.numberText === null || operand.type === "float")) {
      fail("unsupported", "CUE interpolation cannot preserve the operand's numeric spelling", span);
    }
  }

  return interpolationScalar(value, span);
}

export function interpolateArithmetic(value: ArithmeticValue | undefined, span: Span): string | undefined {
  return value === undefined ? undefined : literalInterpolation(arithmeticResult(value, span), span);
}

export function renderInterpolation<T>(
  parts: readonly T[],
  read: (part: T) => string | undefined,
  span: Span,
  budget: Budget,
): string | undefined {
  const texts: string[] = [];
  let complete = true;
  let length = 0;
  for (const part of parts) {
    const text = read(part);
    budget.consume(span, 1 + Math.ceil((text?.length ?? 0) / 32));
    if (text === undefined) {
      complete = false;
      continue;
    }

    length += text.length;
    if (length > limits.string) fail("limit", "CUE interpolation exceeds the string limit", span);

    texts.push(text);
  }

  return complete ? texts.join("") : undefined;
}
