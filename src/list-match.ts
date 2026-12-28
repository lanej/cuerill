import { present } from "./ast.js";
import type { Span } from "./ast.js";
import { finalValidationBudget, validFinal } from "./final-validation.js";
import { choice, meet } from "./value.js";
import type { Atom, Budget, Choice } from "./value.js";

export interface ListMatch {
  readonly count: Choice;
  readonly item: Choice;
}

export function sameListMatches(
  a: readonly ListMatch[] | undefined,
  b: readonly ListMatch[] | undefined,
  same: (left: Choice, right: Choice) => boolean,
): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.length === b.length &&
      a.every((match, i) => {
        const other = present(b[i]);
        return same(match.count, other.count) && same(match.item, other.item);
      }))
  );
}

export function matchesList(
  prefix: readonly Choice[],
  requirement: ListMatch,
  budget: Budget,
  span: Span,
  depth = 0,
): boolean {
  let count = 0;
  const validation = finalValidationBudget(budget, span);
  for (const item of prefix) {
    if (validFinal(meet(item, requirement.item, validation, depth + 1), validation, depth + 1)) count++;
  }

  const number: Atom = { kind: "scalar", type: "int", literal: count, sources: [span] };
  return meet(choice(number), requirement.count, budget, depth).branches.length !== 0;
}
