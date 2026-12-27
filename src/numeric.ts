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

function integer(value: bigint, span: Span): { value: number; decimal: false } {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    fail("unsupported", "Numeric literal exceeds the supported JavaScript range", span);
  }

  return { value: number, decimal: false };
}

export function parseNumeric(text: string, span: Span): { value: number; decimal: boolean } {
  if (text.length > 512) {
    fail("limit", "CUE numeric literal exceeds 512 source characters", span);
  }

  if (radixPrefix.test(text)) {
    if (!radixLiteral.test(text)) {
      fail("syntax", "Invalid CUE base-prefixed integer", span);
    }

    const negative = text.startsWith("-");
    const magnitude = BigInt(text.slice(negative ? 1 : 0).replaceAll("_", ""));
    return integer(negative ? -magnitude : magnitude, span);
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

    return integer(scaled / denominator, span);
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
  if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
    fail("unsupported", "Numeric literal exceeds the supported JavaScript range", span);
  }

  if (decimal && decimalKey(spelling) !== decimalKey(String(value))) {
    fail("unsupported", "CUE decimal cannot round-trip through a JavaScript number", span);
  }

  return { value: value === 0 ? 0 : value, decimal };
}
