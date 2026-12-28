import { packInteger } from "./numeric.js";
import type { Constraint } from "./value.js";

type PredeclaredType = Pick<Constraint, "type" | "lower" | "upper">;

function integerRange(bits: bigint, signed: boolean): PredeclaredType {
  const magnitude = 1n << (signed ? bits - 1n : bits);

  return {
    type: "int",
    lower: { value: signed ? packInteger(-magnitude) : 0, inclusive: true },
    upper: { value: packInteger(magnitude - 1n), inclusive: true },
  };
}

function numberRange(maximum: bigint): PredeclaredType {
  return {
    type: "number",
    lower: { value: -maximum, inclusive: true },
    upper: { value: maximum, inclusive: true },
  };
}

const types = new Map<string, PredeclaredType>([
  ["bytes", { type: "bytes" }],
  ["uint", { type: "int", lower: { value: 0, inclusive: true } }],
  ["rune", { type: "int", lower: { value: 0, inclusive: true }, upper: { value: 0x10ffff, inclusive: true } }],
  ["int8", integerRange(8n, true)],
  ["uint8", integerRange(8n, false)],
  ["int16", integerRange(16n, true)],
  ["uint16", integerRange(16n, false)],
  ["int32", integerRange(32n, true)],
  ["uint32", integerRange(32n, false)],
  ["int64", integerRange(64n, true)],
  ["uint64", integerRange(64n, false)],
  ["int128", integerRange(128n, true)],
  ["uint128", integerRange(128n, false)],
  // CUE's exact decimal bounds accept both numeric kinds and do not round values.
  ["float32", numberRange(340282346638528859811704183484516925440n)],
  ["float64", numberRange(1797693134862315708145274237317043567981n * 10n ** 269n)],
]);

export function predeclaredType(name: string): PredeclaredType | undefined {
  return types.get(name.startsWith("__") ? name.slice(2) : name);
}
