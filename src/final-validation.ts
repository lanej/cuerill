import { fail, limits, present } from "./ast.js";
import type { Span } from "./ast.js";
import { sameAlternative } from "./equivalence.js";
import { violatesPresentListConstraints } from "./list-constraints.js";
import { Budget, invalidDefinition, missingHiddenRequirement, recursiveBody } from "./value.js";
import type { Atom, Choice } from "./value.js";

const finalBudgets = new WeakSet<Budget>();

export function isFinalValidationBudget(budget: Budget): boolean {
  return finalBudgets.has(budget);
}

export function finalValidationBudget(budget: Budget, span: Span): Budget {
  if (isFinalValidationBudget(budget)) return budget;

  const nested = new Budget((units) => budget.consume(span, units));
  finalBudgets.add(nested);
  return nested;
}

/** Check an evaluated intersection with CUE's Final option. */
export function validFinal(value: Choice, budget: Budget, depth = 0, required = true): boolean {
  return validate(value, budget, depth, required);
}

function validate(value: Choice, budget: Budget, depth: number, required: boolean): boolean {
  const span = present(value.sources[0]);
  budget.consume(span);
  if (depth > limits.depth) fail("limit", "CUE final validation nesting limit exceeded", span);

  if (value.branches.length === 0) return false;
  if (!required || value.branches.length === 1) {
    return value.branches.some((atom) => validateAtom(atom, budget, depth, required));
  }

  // A disjunction has no selected fields to finalize until unification leaves
  // a single viable alternative. Defaults do not select a branch for Final.
  let candidate: Atom | undefined;
  let candidateFinal: boolean | undefined;
  for (const atom of value.branches) {
    if (!validateAtom(atom, budget, depth, false)) continue;

    if (candidate === undefined) {
      candidate = atom;
      continue;
    }

    if (sameAlternative(candidate, atom, budget, span, "final", depth)) continue;

    candidateFinal ??= validateAtom(candidate, budget, depth, true);
    if (
      !candidateFinal &&
      sameAlternative(candidate, atom, budget, span, "declaredFields", depth) &&
      !validateAtom(atom, budget, depth, true)
    ) {
      fail("unsupported", "CUE final validation cannot establish equivalence of required alternatives", span);
    }

    return true;
  }

  return candidate !== undefined && (candidateFinal ?? validateAtom(candidate, budget, depth, true));
}

function validateAtom(atom: Atom, budget: Budget, depth: number, required: boolean): boolean {
  const span = present(atom.sources[0]);
  budget.consume(span);
  switch (atom.kind) {
    case "recursive":
      return validate(recursiveBody(atom), budget, depth + 1, required);
    case "scalar":
      return true;
    case "list":
      if (atom.lengthBounds?.withoutShape === true) return true;

      return (
        !violatesPresentListConstraints(atom, (units) => budget.consume(span, units), "final", depth) &&
        atom.prefix.every((item) => validate(item, budget, depth + 1, required))
      );
    case "struct":
      if (atom.conditionalGuards !== undefined) {
        fail("unsupported", "CUE final validation needs resolved conditional guards", span);
      }

      if ((required && missingHiddenRequirement(atom, budget)) || invalidDefinition(atom, budget, depth)) return false;

      for (const field of atom.fields.values()) {
        budget.consume(span);
        if (required && field.presence === "required") return false;
        if (field.presence !== "regular") continue;

        if (field.references !== undefined) {
          fail("unsupported", "CUE final validation needs resolved field references", present(field.value.sources[0]));
        }

        if (!validate(field.value, budget, depth + 1, required)) return false;
      }

      return true;
  }
}
