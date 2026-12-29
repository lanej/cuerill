import { fail } from "./ast.js";
import type { ArithmeticOperator, IntegerOperator, Span } from "./ast.js";
import { decimalKey, decimalParts, decimalScale, formatDecimal, packDecimal } from "./numeric.js";
import type { CueNumber } from "./numeric.js";
import type { Budget } from "./value.js";

export interface ExactNumber {
  readonly coefficient: bigint;
  readonly scale: number;
  readonly float: boolean;
  readonly display?: { readonly scale: number; readonly negativeZero: boolean };
}

export function exactNumber(value: CueNumber, float: boolean, numberText: string | null | undefined): ExactNumber {
  const exact = { ...decimalParts(value), float };
  if (numberText === null || (float && numberText === undefined)) {
    return exact;
  }

  const displayScale = numberText === undefined ? 0 : decimalScale(numberText);
  if (Math.abs(displayScale) > 1024) {
    return exact;
  }

  return {
    ...exact,
    display: { scale: displayScale, negativeZero: value === 0 && numberText?.startsWith("-") === true },
  };
}

export function chargeArithmetic(
  left: ExactNumber,
  right: ExactNumber,
  division: boolean,
  span: Span,
  budget: Budget,
): void {
  const leftDigits = left.coefficient.toString().length + Math.max(-left.scale, 0);
  const rightDigits = right.coefficient.toString().length + Math.max(-right.scale, 0);
  const width = leftDigits + rightDigits + Math.abs(left.scale - right.scale);
  const divisorWork = division ? Math.ceil((leftDigits * rightDigits) / 64) : 0;
  budget.consume(span, Math.ceil(width / 16) + divisorWork);
}

export function negate(value: ExactNumber): ExactNumber {
  return {
    ...value,
    coefficient: -value.coefficient,
    ...(value.display ? { display: { ...value.display, negativeZero: false } } : {}),
  };
}

function width(coefficient: bigint): number {
  const text = coefficient.toString();
  return text.startsWith("-") ? text.length - 1 : text.length;
}

export function arithmeticText(value: ExactNumber): string | null {
  if (!value.display) {
    return null;
  }

  const { scale, negativeZero } = value.display;
  const sign = value.coefficient < 0n || negativeZero ? "-" : "";
  const digits = value.coefficient < 0n ? (-value.coefficient).toString() : value.coefficient.toString();
  const coefficient = value.coefficient === 0n ? digits : digits.padEnd(digits.length + scale - value.scale, "0");
  return sign + formatDecimal(coefficient, scale);
}

const precision = 34;

function normalized(coefficient: bigint, scale: number, float: boolean, span: Span): ExactNumber {
  if (coefficient === 0n) {
    return { coefficient: 0n, scale: 0, float };
  }

  const digits = coefficient.toString();
  const trimmed = digits.replace(/0+$/, "");
  const normalizedScale = scale + trimmed.length - digits.length;
  if (Math.abs(normalizedScale) > 1024) {
    fail("limit", "CUE arithmetic intermediate exceeds the bounded exact representation", span);
  }

  return { coefficient: BigInt(trimmed), scale: normalizedScale, float };
}

// CUE v0.17 applies 34 significant digits and rounds ties away from zero.
function roundMagnitude(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  return (numerator % denominator) * 2n >= denominator ? quotient + 1n : quotient;
}

function roundToPrecision(coefficient: bigint, scale: number, float: boolean, span: Span): ExactNumber {
  const discard = width(coefficient) - precision;
  if (discard <= 0) return normalized(coefficient, scale, float, span);

  const negative = coefficient < 0n;
  const rounded = roundMagnitude(negative ? -coefficient : coefficient, 10n ** BigInt(discard));
  return normalized(negative ? -rounded : rounded, scale - discard, float, span);
}

function divide(left: ExactNumber, right: ExactNumber, span: Span): ExactNumber | undefined {
  if (right.coefficient === 0n) {
    return undefined;
  }

  if (left.coefficient === 0n) {
    const value = { coefficient: 0n, scale: 0, float: true };
    if (!left.display || !right.display) {
      return value;
    }

    return { ...value, display: { scale: left.display.scale > right.display.scale ? 1 : 0, negativeZero: false } };
  }

  const negative = left.coefficient < 0n !== right.coefficient < 0n;
  let numerator = left.coefficient < 0n ? -left.coefficient : left.coefficient;
  let denominator = right.coefficient < 0n ? -right.coefficient : right.coefficient;
  let shift = width(denominator) - width(numerator);
  if (shift >= 0) numerator *= 10n ** BigInt(shift);
  else denominator *= 10n ** BigInt(-shift);

  if (numerator < denominator) {
    numerator *= 10n;
    shift++;
  }

  const coefficient = roundMagnitude(numerator * 10n ** BigInt(precision - 1), denominator);
  const scale = left.scale - right.scale + shift + precision - 1;
  const value = normalized(negative ? -coefficient : coefficient, scale, true, span);

  // CUE reduces trailing zeros, retaining one decimal place if the raw quotient had a fraction.
  const displayScale = scale > 0 && value.scale <= 0 ? value.scale + 1 : value.scale;
  return { ...value, display: { scale: displayScale, negativeZero: false } };
}

export function calculate(
  op: ArithmeticOperator,
  left: ExactNumber,
  right: ExactNumber,
  span: Span,
): ExactNumber | undefined {
  if (op === "/") {
    return divide(left, right, span);
  }

  const float = left.float || right.float;
  const scale = op === "*" ? left.scale + right.scale : Math.max(left.scale, right.scale);
  let coefficient: bigint;
  if (op === "*") {
    coefficient = left.coefficient * right.coefficient;
  } else {
    const a = left.coefficient * 10n ** BigInt(scale - left.scale);
    const b = right.coefficient * 10n ** BigInt(scale - right.scale);
    coefficient = op === "+" ? a + b : a - b;
  }

  const value = roundToPrecision(coefficient, scale, float, span);
  if (!left.display || !right.display) {
    return value;
  }

  const a = left.display.scale;
  const b = right.display.scale;
  const preferred = op === "*" ? a + b : Math.max(a, b);
  const leftNegative = left.coefficient < 0n || left.display.negativeZero;
  const rightNegative = right.coefficient < 0n || right.display.negativeZero;
  const negativeZero =
    coefficient === 0n &&
    (op === "*" ? leftNegative !== rightNegative : leftNegative && rightNegative !== (op === "-"));
  const displayScale =
    coefficient === 0n ? preferred : Math.min(preferred, value.scale + precision - width(value.coefficient));
  if (Math.abs(displayScale) > 1024) {
    return value;
  }

  return { ...value, display: { scale: displayScale, negativeZero } };
}

export function calculateInteger(
  op: IntegerOperator,
  left: ExactNumber,
  right: ExactNumber,
  span: Span,
): ExactNumber | undefined {
  if (left.float || right.float || right.coefficient === 0n) {
    return undefined;
  }

  const dividend = left.coefficient * 10n ** BigInt(-left.scale);
  const divisor = right.coefficient * 10n ** BigInt(-right.scale);
  const remainder = dividend % divisor;
  let result: bigint;
  if (op === "quo") {
    result = dividend / divisor;
  } else if (op === "rem") {
    result = remainder;
  } else {
    // Euclidean division keeps the remainder nonnegative for either divisor sign.
    const modulus = remainder < 0n ? remainder + (divisor < 0n ? -divisor : divisor) : remainder;
    result = op === "mod" ? modulus : (dividend - modulus) / divisor;
  }

  return { ...normalized(result, 0, false, span), display: { scale: 0, negativeZero: false } };
}

export function authoredNumber(value: ExactNumber): CueNumber {
  return packDecimal(value.coefficient, value.scale);
}

export function roundTrip(value: ExactNumber, span: Span): number {
  const spelling = value.coefficient.toString() + "e" + String(-value.scale);
  const number = Number(spelling);
  if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) {
    fail("unsupported", "CUE arithmetic result exceeds the supported JavaScript range", span);
  }

  if (decimalKey(spelling) !== decimalKey(String(number))) {
    fail("unsupported", "CUE arithmetic result cannot round-trip through a JavaScript number", span);
  }

  return number;
}
