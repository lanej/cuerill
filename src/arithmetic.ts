import { fail, present } from "./ast.js";
import type { ArithmeticOperator, IntegerOperator, Span } from "./ast.js";
import { decimalKey } from "./numeric.js";

export interface ExactNumber {
  readonly coefficient: bigint;
  readonly scale: number;
  readonly float: boolean;
}

export function exactNumber(value: number, float: boolean): ExactNumber {
  const [digits, scale] = decimalKey(String(value)).split(":");

  return { coefficient: BigInt(present(digits)), scale: Number(scale ?? 0), float };
}

export function negate(value: ExactNumber): ExactNumber {
  return { ...value, coefficient: -value.coefficient };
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
    return { coefficient: 0n, scale: 0, float: true };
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

  return normalized(negative ? -coefficient : coefficient, left.scale - right.scale + places, true, span);
}

export function calculate(
  op: ArithmeticOperator,
  left: ExactNumber,
  right: ExactNumber,
  span: Span,
): ExactNumber | undefined {
  const float = left.float || right.float;
  switch (op) {
    case "*":
      return normalized(left.coefficient * right.coefficient, left.scale + right.scale, float, span);
    case "/":
      return divide(left, right, span);
    case "+":
    case "-": {
      const scale = Math.max(left.scale, right.scale);
      const a = left.coefficient * 10n ** BigInt(scale - left.scale);
      const b = right.coefficient * 10n ** BigInt(scale - right.scale);

      return normalized(op === "+" ? a + b : a - b, scale, float, span);
    }
  }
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

  return normalized(result, 0, false, span);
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
