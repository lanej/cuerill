import { fail, limits, present } from "./ast.js";
import type { Span } from "./ast.js";
import { violatesPresentListConstraints } from "./list-constraints.js";
import { choice, invalidDefinition, meet } from "./value.js";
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

// CUE uses final validation of the intersection. This accepts incomplete
// regular fields and scalar constraints, but rejects unsatisfied required fields.
function validFinal(value: Choice, budget: Budget, depth: number): boolean {
  const span = present(value.sources[0]);
  budget.consume(span);
  if (depth > limits.depth) fail("limit", "CUE list matching nesting limit exceeded", span);

  if (
    value.branches.filter((branch) => branch.kind === "struct").length > 1 &&
    value.branches.some((branch) => {
      if (branch.kind !== "struct") return false;

      for (const field of branch.fields.values()) {
        budget.consume(span);
        if (field.presence === "required") return true;
      }

      return false;
    })
  ) {
    fail("unsupported", "list.MatchN cannot finalize required fields across unresolved struct alternatives", span);
  }

  return value.branches.some((atom) => {
    budget.consume(span);
    if (atom.kind === "recursive") {
      fail("unsupported", "list.MatchN cannot finalize an unresolved recursive CUE struct", span);
    }

    if (atom.kind === "struct") {
      if (invalidDefinition(atom, budget, depth)) return false;

      for (const field of atom.fields.values()) {
        budget.consume(span);
        if (field.references !== undefined && field.presence !== "optional") {
          fail("unsupported", "list.MatchN cannot finalize unresolved field references", span);
        }

        if (
          field.presence === "required" ||
          (field.presence === "regular" && !validFinal(field.value, budget, depth + 1))
        ) {
          return false;
        }
      }
    }

    if (atom.kind === "list") {
      if (atom.lengthBounds?.withoutShape === true) return true;

      const violates = violatesPresentListConstraints(
        atom,
        (units) => {
          budget.consume(span, units);
        },
        "final",
        depth,
      );

      return !violates && atom.prefix.every((item) => validFinal(item, budget, depth + 1));
    }

    return true;
  });
}

export function matchesList(
  prefix: readonly Choice[],
  requirement: ListMatch,
  budget: Budget,
  span: Span,
  depth = 0,
): boolean {
  let count = 0;
  for (const item of prefix) {
    if (validFinal(meet(item, requirement.item, budget, depth + 1), budget, depth + 1)) count++;
  }

  const number: Atom = { kind: "scalar", type: "int", literal: count, sources: [span] };
  return meet(choice(number), requirement.count, budget, depth).branches.length !== 0;
}
