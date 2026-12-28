import { arithmeticText, authoredNumber, calculate, chargeArithmetic, exactNumber } from "./arithmetic.js";
import type { ExactNumber } from "./arithmetic.js";
import { fail, present } from "./ast.js";
import type { Span } from "./ast.js";
import { compareNumeric, isNumeric } from "./numeric.js";
import type { CueNumber } from "./numeric.js";
import { builtinOperand } from "./builtins.js";
import { choice } from "./value.js";
import type { Atom, Budget, Choice, Constraint } from "./value.js";

type NumericAtom = Constraint & { readonly literal: CueNumber };
type Reducer = "Avg" | "Max" | "Min" | "Product" | "Sum";

function numeric(atom: Atom | undefined): atom is NumericAtom {
  return atom?.kind === "scalar" && isNumeric(atom.literal);
}

function exact(atom: NumericAtom): ExactNumber {
  return exactNumber(atom.literal, atom.type === "float", atom.numberText);
}

function numberResult(value: ExactNumber, sources: readonly Span[], span: Span): Choice {
  const literal = authoredNumber(value);
  const isInteger = typeof literal === "bigint" || Number.isInteger(literal);
  // The standard-library bridge converts integral decimals to CUE integers.
  let numberText: string | null;
  if (!isInteger) {
    numberText = arithmeticText(value);
  } else if (literal !== 0) {
    numberText = String(literal);
  } else {
    numberText = value.display === undefined ? null : "0";
    if (value.display?.negativeZero === true) numberText = "-0";
  }

  return choice({
    kind: "scalar",
    type: isInteger ? "int" : "float",
    literal,
    sources,
    ...(!isInteger || numberText !== String(literal) ? { numberText } : {}),
  });
}

export function reduceNumericList(
  name: Reducer,
  items: readonly Choice[],
  sources: readonly Span[],
  span: Span,
  budget: Budget,
): Choice | undefined {
  const operands: NumericAtom[] = [];
  for (const item of items) {
    budget.consume(span);
    const operand = builtinOperand(item, budget, span, true);
    if (!numeric(operand)) return undefined;

    operands.push(operand);
  }

  if (name === "Max" || name === "Min") {
    let selected = operands[0];
    if (!selected) return undefined;

    for (const item of operands) {
      budget.consume(span);
      // Mixed number and bigint ordering preserves the supported decimal and integer values.
      const order = compareNumeric(item.literal, selected.literal);
      if (name === "Max" ? order > 0 : order < 0) selected = item;
    }

    return numberResult(exact(selected), sources, span);
  }

  if (name === "Avg" && operands.length === 0) return undefined;

  const op = name === "Product" ? "*" : "+";
  let value = exactNumber(name === "Product" ? 1 : 0, false, undefined);
  for (const item of operands) {
    const operand = exact(item);
    chargeArithmetic(value, operand, false, span, budget);
    value = present(calculate(op, value, operand, span));
  }

  if (name === "Avg") {
    const count = exactNumber(operands.length, false, undefined);
    chargeArithmetic(value, count, true, span, budget);
    value = present(calculate("/", value, count, span));
  }

  return numberResult(value, sources, span);
}

export function numericListRange(
  args: readonly (Atom | undefined)[],
  sources: readonly Span[],
  span: Span,
  budget: Budget,
): Choice | undefined {
  const [first, end, increment] = args;
  if (!numeric(first) || !numeric(end) || !numeric(increment) || increment.literal === 0) return undefined;

  let current = exact(first);
  const limit = exact(end);
  const step = exact(increment);
  chargeArithmetic(current, limit, false, span, budget);
  chargeArithmetic(current, step, false, span, budget);
  const scale = Math.max(current.scale, limit.scale, step.scale);
  const align = (value: ExactNumber) => value.coefficient * 10n ** BigInt(scale - value.scale);
  const distance = align(limit) - align(current);
  const stride = align(step);
  if ((distance > 0n && stride < 0n) || (distance < 0n && stride > 0n)) return undefined;

  const width = distance < 0n ? -distance : distance;
  const jump = stride < 0n ? -stride : stride;
  const count = (width + jump - 1n) / jump;
  if (count > BigInt(budget.remaining)) {
    fail("limit", "CUE list.Range output exceeds the semantic work limit", span);
  }

  const prefix: Choice[] = [];
  const size = Number(count);
  for (let index = 0; index < size; index++) {
    budget.consume(span);
    prefix.push(numberResult(current, sources, span));
    chargeArithmetic(current, step, false, span, budget);
    current = present(calculate("+", step, current, span));
  }

  return choice({ kind: "list", prefix, rest: undefined, sources });
}
