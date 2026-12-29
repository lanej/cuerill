import { fail, present } from "./ast.js";
import type { ArithmeticOperator, IntegerOperator, Span } from "./ast.js";
import { decimalKey, decimalScale, formatDecimal, packInteger } from "./numeric.js";
import type { CueNumber } from "./numeric.js";
import type { Budget } from "./value.js";

export interface ExactNumber {
  readonly coefficient: bigint;
  readonly scale: number;
  readonly float: boolean;
  readonly display?: { readonly scale: number; readonly negativeZero: boolean };
}

export function exactNumber(value: CueNumber, float: boolean, numberText: string | null | undefined): ExactNumber {
  const [digits, scale] = decimalKey(String(value)).split(":");
  const exact = { coefficient: BigInt(present(digits)), scale: Number(scale ?? 0), float };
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

function normalized(coefficient: bigint, scale: number, float: boolean, span: Span): ExactNumber {
  if (coefficient === 0n) {
    return { coefficient: 0n, scale: 0, float };
  }

  const digits = coefficient.toString();
  const trimmed = digits.replace(/0+$/, "");
  const normalizedScale = scale + trimmed.length - digits.length;
  const length = trimmed.startsWith("-") ? trimmed.length - 1 : trimmed.length;
  if (Math.abs(normalizedScale) > 1024) {
    fail("limit", "CUE arithmetic intermediate exceeds the bounded exact representation", span);
  }

  // CUE v0.17 uses 34-digit arithmetic for both CUE numeric kinds.
  if (length > 34) {
    fail("unsupported", "CUE arithmetic would require decimal rounding", span);
  }

  return { coefficient: BigInt(trimmed), scale: normalizedScale, float };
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
  const numerator = left.coefficient < 0n ? -left.coefficient : left.coefficient;
  const denominator = right.coefficient < 0n ? -right.coefficient : right.coefficient;
  let a = numerator;
  let b = denominator;
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }

  let reduced = denominator / a;
  let twos = 0;
  let fives = 0;
  while (reduced % 2n === 0n) {
    twos++;
    reduced /= 2n;
  }
  while (reduced % 5n === 0n) {
    fives++;
    reduced /= 5n;
  }
  if (reduced !== 1n) {
    fail("unsupported", "CUE arithmetic division would require decimal rounding", span);
  }

  const places = Math.max(twos, fives);
  const coefficient = (numerator / a) * 2n ** BigInt(places - twos) * 5n ** BigInt(places - fives);

  const value = normalized(negative ? -coefficient : coefficient, left.scale - right.scale + places, true, span);
  // CUE reduces exact quotients, keeping one decimal digit when reduction removes every decimal place.
  const fractional = width(value.coefficient) - value.scale <= 33;
  const scale = fractional && value.scale <= 0 ? value.scale + 1 : value.scale;

  return { ...value, display: { scale, negativeZero: false } };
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

  const value = normalized(coefficient, scale, float, span);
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
    coefficient === 0n ? preferred : Math.min(preferred, value.scale + 34 - width(value.coefficient));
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

export function authoredNumber(value: ExactNumber, span: Span): CueNumber {
  if (value.scale === 0) return packInteger(value.coefficient);
  if (value.scale < 0) return packInteger(value.coefficient * 10n ** BigInt(-value.scale));

  return roundTrip(value, span);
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
