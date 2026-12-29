import { arithmeticText, authoredNumber, calculate, chargeArithmetic, exactNumber } from "./arithmetic.js";
import type { ExactNumber } from "./arithmetic.js";
import { fail, present } from "./ast.js";
import type { Span } from "./ast.js";
import { compareNumeric, isNumeric, sameScalar } from "./numeric.js";
import type { CueNumber } from "./numeric.js";
import { builtinOperand } from "./builtins.js";
import { listCallPrefix } from "./list-constraints.js";
import { pendingCallArgument } from "./call-argument.js";
import { choice } from "./value.js";
import type { Atom, Budget, Choice, Constraint } from "./value.js";

type NumericAtom = Constraint & { readonly literal: CueNumber };
export type NumericReducer = "Avg" | "Max" | "Min" | "Product" | "Sum";

export function isNumericReducer(name: string | undefined): name is NumericReducer {
  return name === "Sum" || name === "Product" || name === "Avg" || name === "Min" || name === "Max";
}

function numeric(atom: Atom | undefined): atom is NumericAtom {
  return atom?.kind === "scalar" && isNumeric(atom.literal);
}

function exact(atom: NumericAtom): ExactNumber {
  return exactNumber(atom.literal, atom.type === "float", atom.numberText);
}

function numberResult(value: ExactNumber, sources: readonly Span[]): Choice {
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
  name: NumericReducer,
  items: readonly Choice[],
  sources: readonly Span[],
  span: Span,
  budget: Budget,
): Choice | undefined {
  const result = reducePrefix(name, items, sources, span, budget);
  return result === pendingCallArgument ? undefined : result;
}

export function reduceLiveNumericList(
  name: NumericReducer,
  atom: Atom | undefined,
  span: Span,
  budget: Budget,
  final = false,
): Choice | typeof pendingCallArgument | undefined {
  if (atom?.kind !== "list") return undefined;

  const state = listCallPrefix(
    atom,
    (units) => {
      budget.consume(span, units);
    },
    final,
  );
  if (state === "invalid") return undefined;

  if (state === "pending") return pendingCallArgument;

  return reducePrefix(name, atom.prefix, [span], span, budget, final);
}

function reducePrefix(
  name: NumericReducer,
  items: readonly Choice[],
  sources: readonly Span[],
  span: Span,
  budget: Budget,
  final = false,
): Choice | typeof pendingCallArgument | undefined {
  const operands: NumericAtom[] = [];
  for (const item of items) {
    budget.consume(span);
    if (item.branches.length === 0) return undefined;

    const operand = builtinOperand(item, budget, span, true);
    if (operand === undefined) return pendingCallArgument;

    if (!numeric(operand)) {
      if (
        final &&
        operand.kind === "list" &&
        listCallPrefix(
          operand,
          (units) => {
            budget.consume(span, units);
          },
          true,
        ) === "pending"
      ) {
        return pendingCallArgument;
      }

      if (
        operand.kind === "scalar" &&
        operand.literal === undefined &&
        (operand.type === "any" || operand.type === "number" || operand.type === "int" || operand.type === "float")
      ) {
        return pendingCallArgument;
      }

      return undefined;
    }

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

    return numberResult(exact(selected), sources);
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

  return numberResult(value, sources);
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
  const direction = step.coefficient < 0n ? -1 : 1;
  let order = compareNumeric(first.literal, end.literal) * direction;
  if (order > 0) return undefined;

  const prefix: Choice[] = [];
  let literal = first.literal;
  while (order < 0) {
    budget.consume(span);
    prefix.push(numberResult(current, sources));
    chargeArithmetic(current, step, false, span, budget);
    current = present(calculate("+", step, current, span));
    const next = authoredNumber(current);
    if (sameScalar(next, literal)) {
      fail("limit", "CUE list.Range step cannot advance at decimal precision", span);
    }

    literal = next;
    order = compareNumeric(literal, end.literal) * direction;
  }

  return choice({ kind: "list", prefix, rest: undefined, sources });
}
