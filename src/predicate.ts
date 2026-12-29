import { present } from "./ast.js";
import type { Span } from "./ast.js";
import { isNestedScalarCall } from "./scalar-call.js";
import { arithmeticSource } from "./arithmetic-plan.js";
import { resolveComparisonOperand, runComparison, scalarSource } from "./comparison.js";
import type {
  ComparisonArithmeticReader,
  ComparisonCallReader,
  ComparisonOperand,
  ComparisonPlan,
  ComparisonReader,
  ComparisonTermPlan,
  ComparisonValue,
} from "./comparison.js";
import type { Budget } from "./value.js";

export type LogicalOperator = "logicalAnd" | "logicalOr";
export type PredicatePlan =
  | { readonly kind: "operand"; readonly value: ComparisonOperand; readonly span: Span }
  | { readonly kind: "comparison"; readonly comparison: ComparisonPlan; readonly span: Span }
  | { readonly kind: "not"; readonly value: PredicatePlan; readonly span: Span }
  | { readonly kind: LogicalOperator; readonly values: readonly PredicatePlan[]; readonly span: Span };

export function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function combineLogical(op: LogicalOperator, left: boolean | undefined, right: unknown): boolean | undefined {
  if (left === undefined || right === undefined) return undefined;

  const usesRight = op === "logicalAnd" ? left : !left;

  return usesRight ? booleanValue(right) : left;
}

export const incompletePredicate = Symbol("incomplete CUE predicate");

export function runPredicate(
  plan: PredicatePlan,
  read: ComparisonReader,
  budget: Budget,
  readCall?: ComparisonCallReader,
  readArithmetic?: ComparisonArithmeticReader,
): boolean | undefined {
  return booleanValue(evaluatePredicate(plan, read, budget, undefined, readCall, readArithmetic));
}

/** Remaining references in a predicate lowered during Final have incomplete operands. */
export function runFinalPredicate(
  plan: PredicatePlan,
  budget: Budget,
  nonBoolean: (operand: ComparisonOperand) => boolean,
): boolean | typeof incompletePredicate | undefined {
  const result = evaluatePredicate(plan, () => undefined, budget, nonBoolean);
  return result === incompletePredicate ? result : booleanValue(result);
}

function evaluatePredicate(
  plan: PredicatePlan,
  read: ComparisonReader,
  budget: Budget,
  nonBoolean?: (operand: ComparisonOperand) => boolean,
  readCall?: ComparisonCallReader,
  readArithmetic?: ComparisonArithmeticReader,
): ComparisonValue | typeof incompletePredicate | undefined {
  const final = nonBoolean !== undefined;
  const pending = (operand: ComparisonOperand) =>
    scalarSource(operand) || arithmeticSource(operand) || isNestedScalarCall(operand);
  function evaluate(node: PredicatePlan): ComparisonValue | typeof incompletePredicate | undefined {
    budget.consume(node.span);
    switch (node.kind) {
      case "operand":
        return final && pending(node.value)
          ? incompletePredicate
          : resolveComparisonOperand(node.value, read, budget, false, readCall, readArithmetic);
      case "comparison": {
        if (final) {
          const { first, terms } = node.comparison;
          let incomplete = pending(first);
          let prefixLength = 0;
          if (first === undefined) return undefined;

          for (const term of terms) {
            budget.consume(term.span);
            if ("right" in term) {
              if (term.right === undefined) return undefined;

              incomplete ||= pending(term.right);
            }

            if (!incomplete) prefixLength++;
          }

          if (incomplete) {
            // A later incomplete operand must not hide an error in the resolved prefix.
            if (
              prefixLength > 0 &&
              runComparison({ ...node.comparison, terms: terms.slice(0, prefixLength) }, read, budget) === undefined
            ) {
              return undefined;
            }

            return incompletePredicate;
          }
        }

        return runComparison(node.comparison, read, budget, readCall, readArithmetic);
      }
      case "not": {
        if (node.value.kind === "operand" && nonBoolean?.(node.value.value) === true) return undefined;

        const operand = evaluate(node.value);
        if (operand === incompletePredicate) return operand;

        const value = booleanValue(operand);
        return value === undefined ? undefined : !value;
      }
      case "logicalAnd":
      case "logicalOr": {
        let result = evaluate(present(node.values[0]));
        for (let index = 1; index < node.values.length; index++) {
          const right = evaluate(present(node.values[index]));
          if (final && (result === undefined || right === undefined)) return undefined;

          result =
            result === incompletePredicate || right === incompletePredicate
              ? incompletePredicate
              : combineLogical(node.kind, booleanValue(result), right);
        }

        return result;
      }
    }
  }

  return evaluate(plan);
}

export function mapPredicateOperands(
  plan: PredicatePlan,
  operand: (value: ComparisonOperand, structural?: boolean) => ComparisonOperand,
  charge: (span: Span, units: number) => void,
): PredicatePlan {
  function rewrite(node: PredicatePlan): PredicatePlan {
    charge(node.span, 1);
    switch (node.kind) {
      case "operand": {
        const value = operand(node.value);

        return value === node.value ? node : { ...node, value };
      }
      case "comparison": {
        const original = node.comparison;
        charge(node.span, original.terms.length);
        const structural = original.structuralEquality === true;
        const first = operand(original.first, structural);
        let terms: ComparisonTermPlan[] | undefined;
        for (const [index, term] of original.terms.entries()) {
          if (!("right" in term)) continue;

          const right = operand(term.right, structural);
          if (right === term.right) continue;

          terms ??= [...original.terms];
          terms[index] = { ...term, right };
        }

        return first === original.first && terms === undefined
          ? node
          : { ...node, comparison: { ...original, first, terms: terms ?? original.terms } };
      }
      case "not": {
        const value = rewrite(node.value);

        return value === node.value ? node : { ...node, value };
      }
      case "logicalAnd":
      case "logicalOr": {
        charge(node.span, node.values.length);
        let values: PredicatePlan[] | undefined;
        for (const [index, original] of node.values.entries()) {
          const value = rewrite(original);
          if (value === original) continue;

          values ??= [...node.values];
          values[index] = value;
        }

        return values === undefined ? node : { ...node, values };
      }
    }
  }

  return rewrite(plan);
}
