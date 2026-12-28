import { fail, present } from "./ast.js";
import type { Span } from "./ast.js";

const integerLiteral = /^-?(?:0|[1-9](?:_?\d)*)$/;
const radixPrefix = /^-?0[xXbo]/;
const radixLiteral = /^-?0(?:[xX]_?[0-9a-fA-F](?:_?[0-9a-fA-F])*|b_?[01](?:_?[01])*|o_?[0-7](?:_?[0-7])*)$/;
const suffixLiteral = /([KMGTP])(i?)$/;
const decimalLiteral = /^-?(?:(?!0_)\d(?:_?\d)*(?:\.(?:_?\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?_?\d(?:_?\d)*)?$/;

export function decimalKey(text: string): string {
  const parts = text.toLowerCase().split("e");
  const mantissa = present(parts[0]);
  const point = mantissa.indexOf(".");
  const coefficient = mantissa.replace(".", "").replace(/^-?0*/, "");
  const digits = coefficient.replace(/0+$/, "");
  const scale =
    (point < 0 ? 0 : mantissa.length - point - 1) - Number(parts[1] ?? 0) + digits.length - coefficient.length;

  return digits.length === 0 ? "0" : (text.startsWith("-") ? "-" : "") + digits + ":" + String(scale);
}

export type CueNumber = number | bigint;

export function isNumeric(value: unknown): value is CueNumber {
  return typeof value === "number" || typeof value === "bigint";
}

export function packInteger(value: bigint): CueNumber {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}

export function parseNumeric(text: string, span: Span): { value: CueNumber; numberText?: string } {
  if (text.length > 512) {
    fail("limit", "CUE numeric literal exceeds 512 source characters", span);
  }

  if (radixPrefix.test(text)) {
    if (!radixLiteral.test(text)) {
      fail("syntax", "Invalid CUE base-prefixed integer", span);
    }

    const negative = text.startsWith("-");
    const magnitude = BigInt(text.slice(negative ? 1 : 0).replaceAll("_", ""));
    return { value: packInteger(negative ? -magnitude : magnitude) };
  }

  const suffix = suffixLiteral.exec(text);
  if (suffix) {
    const mantissa = text.slice(0, suffix.index);
    if (!(mantissa.includes(".") ? decimalLiteral : integerLiteral).test(mantissa)) {
      fail("syntax", "Invalid CUE multiplier mantissa", span);
    }

    const digits = mantissa.replaceAll("_", "");
    const point = digits.indexOf(".");
    const scale = point < 0 ? 0 : digits.length - point - 1;
    const denominator = 10n ** BigInt(scale);
    const multiplierBase = suffix[2] === "i" ? 1024n : 1000n;
    const multiplierPower = "KMGTP".indexOf(present(suffix[1])) + 1;
    const scaled = BigInt(digits.replace(".", "")) * multiplierBase ** BigInt(multiplierPower);
    if (scaled % denominator !== 0n) {
      fail("unsupported", "CUE multiplier must produce an exact integer", span);
    }

    return { value: packInteger(scaled / denominator) };
  }

  const decimal = /[.eE]/.test(text);
  if (!(decimal ? decimalLiteral : integerLiteral).test(text)) {
    fail("unsupported", "Expected a base-10 numeric literal", span);
  }

  const spelling = text.replaceAll("_", "");
  if (decimal) {
    const exponent = Number(spelling.split(/[eE]/)[1] ?? 0);
    if (exponent < -2147483648 || exponent > 2147483647) {
      fail("unsupported", "CUE exponent exceeds the supported range", span);
    }
  }

  const value = Number(spelling);
  if (!decimal) {
    if (value === 0) return { value: 0 };

    return { value: Number.isSafeInteger(value) ? value : BigInt(spelling) };
  }
  if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
    const [digits, scaleText] = decimalKey(spelling).split(":");
    const scale = Number(scaleText ?? 0);
    if (scale > 0) fail("unsupported", "CUE nonintegral decimal exceeds the supported JavaScript range", span);
    if (scale < -1024) fail("limit", "CUE integer exponent exceeds the exact numeric limit", span);

    return { value: BigInt(present(digits)) * 10n ** BigInt(-scale), numberText: decimalText(spelling) };
  }

  if (decimalKey(spelling) !== decimalKey(String(value))) {
    fail("unsupported", "CUE decimal cannot round-trip through a JavaScript number", span);
  }

  return {
    value: value === 0 ? 0 : value,
    numberText: decimalText(spelling),
  };
}

export function decimalScale(spelling: string): number {
  const [mantissa, exponent] = spelling.toLowerCase().split("e");
  const digits = present(mantissa);
  const dot = digits.indexOf(".");

  return (dot < 0 ? 0 : digits.length - dot - 1) - Number(exponent ?? 0);
}

function decimalText(spelling: string): string {
  const mantissa = present(spelling.split(/[eE]/)[0]);
  const coefficient = mantissa.replace(".", "").replace(/^-?0*/, "");
  const scale = decimalScale(spelling);
  const exponent = Number(spelling.split(/[eE]/)[1] ?? 0);
  // CUE leaves zero at exponent zero when its decimal parser exceeds the exponent range.
  if (coefficient === "" && (Math.abs(exponent) > 100_000 || Math.abs(scale) > 100_000)) {
    return "0";
  }

  return formatDecimal(coefficient === "" ? "0" : coefficient, scale);
}

export function formatDecimal(coefficient: string, scale: number): string {
  const adjusted = coefficient.length - scale - 1;
  if (scale >= 0 && (adjusted >= -6 || (coefficient === "0" && scale <= 2000))) {
    if (scale === 0) {
      return coefficient;
    }

    const point = coefficient.length - scale;
    if (point <= 0) {
      return "0." + "0".repeat(-point) + coefficient;
    }

    return coefficient.slice(0, point) + "." + coefficient.slice(point);
  }

  const fraction = coefficient.length === 1 ? "" : "." + coefficient.slice(1);
  return present(coefficient[0]) + fraction + "E" + (adjusted >= 0 ? "+" : "") + String(adjusted);
}
