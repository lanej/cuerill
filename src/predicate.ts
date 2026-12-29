import { present } from "./ast.js";
import type { Scalar, Span } from "./ast.js";
import { resolveComparisonOperand, runComparison } from "./comparison.js";
import type { ComparisonOperand, ComparisonPlan, ComparisonTermPlan } from "./comparison.js";
import type { Budget, OperandReference } from "./value.js";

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

export function runPredicate(
  plan: PredicatePlan,
  read: (reference: OperandReference) => Scalar | undefined,
  budget: Budget,
): boolean | undefined {
  function evaluate(node: PredicatePlan): Scalar | undefined {
    budget.consume(node.span);
    switch (node.kind) {
      case "operand":
        return resolveComparisonOperand(node.value, read, budget);
      case "comparison":
        return runComparison(node.comparison, read, budget);
      case "not": {
        const value = booleanValue(evaluate(node.value));

        return value === undefined ? undefined : !value;
      }
      case "logicalAnd":
      case "logicalOr": {
        let result = booleanValue(evaluate(present(node.values[0])));
        for (let index = 1; index < node.values.length; index++) {
          result = combineLogical(node.kind, result, evaluate(present(node.values[index])));
        }

        return result;
      }
    }
  }

  return booleanValue(evaluate(plan));
}

export function mapPredicateOperands(
  plan: PredicatePlan,
  operand: (value: ComparisonOperand) => ComparisonOperand,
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
        const first = operand(original.first);
        let terms: ComparisonTermPlan[] | undefined;
        for (const [index, term] of original.terms.entries()) {
          if (!("right" in term)) continue;

          const right = operand(term.right);
          if (right === term.right) continue;

          terms ??= [...original.terms];
          terms[index] = { ...term, right };
        }

        return first === original.first && terms === undefined
          ? node
          : { ...node, comparison: { first, terms: terms ?? original.terms } };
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
