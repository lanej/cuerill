import { fail, limits, present } from "./ast.js";
import { violatesPresentListLength } from "./list-length.js";
import { authoredStringOrder } from "./string-list-order.js";
import { authoredMembership, authoredUniqueness, keyStability } from "./list-equality.js";
import { matchesList } from "./list-match.js";
import { Budget } from "./value.js";
import type { Atom, Choice, List } from "./value.js";

type ConstraintCheck = "present" | "nested" | "final";

export function hasListTests(atom: Atom): boolean {
  if (atom.kind !== "list") return false;

  const length = atom.lengthBounds;

  return (
    (length !== undefined && (length.minimum > 0 || length.maximum !== Infinity)) ||
    atom.uniqueItems === true ||
    atom.sortedStrings === true ||
    atom.contains !== undefined ||
    atom.matches !== undefined
  );
}

export function violatesPresentListConstraints(
  list: List,
  spend: (units?: number) => void,
  mode: ConstraintCheck = "present",
  depth = 0,
): boolean {
  const direct = mode === "present";
  if ((direct || (mode === "final" && list.rest === undefined)) && violatesPresentListLength(list)) return true;

  const length = list.lengthBounds;
  if (mode === "final" && length && length.withoutShape !== true && list.prefix.length > length.maximum) return true;

  if (list.contains !== undefined && list.lengthBounds?.withoutShape !== true) {
    const contains = authoredMembership(list, list.contains, (units) => {
      spend(units);
      return true;
    });
    if (contains === "missing" || (direct && contains === "incomplete")) return true;

    if (contains === "unknown") {
      fail("unsupported", "Cannot resolve membership while selecting a CUE list alternative", present(list.sources[0]));
    }
  }

  if (list.matches !== undefined && list.lengthBounds?.withoutShape !== true) {
    const budget = new Budget(spend);
    const span = present(list.sources[0]);
    if (list.matches.some((requirement) => !matchesList(list.prefix, requirement, budget, span, depth))) return true;
  }

  if (list.sortedStrings === true) {
    const order = authoredStringOrder(list, (units) => {
      spend(units);
      return true;
    });
    if (order.kind === "descending" || order.kind === "type" || (direct && order.kind === "incomplete")) return true;
  }

  if (list.uniqueItems !== true) return false;

  const result = authoredUniqueness(list, (units) => {
    spend(units);
    return true;
  });

  return result.kind === "duplicate" && (direct || result.stability !== keyStability.provisional);
}

/** Inspect the list prefix a standard-library call would consume. */
export function listCallPrefix(
  list: List,
  spend: (units?: number) => void,
  final: boolean,
): "ready" | "pending" | "invalid" {
  const length = list.lengthBounds;
  if (length?.withoutShape === true) return "pending";

  const pendingMinimum =
    final && list.rest !== undefined && length !== undefined && list.prefix.length < length.minimum;
  // Final leaves an open minimum pending while checking the other constraints
  // against the present prefix, even if another bound would prevent extension.
  const checked = pendingMinimum ? { ...list, lengthBounds: { ...length, minimum: list.prefix.length } } : list;
  if (violatesPresentListConstraints(checked, spend)) return "invalid";

  return pendingMinimum ? "pending" : "ready";
}

/** CUE can defer nested composite conflicts even when it prunes duplicate scalar values. */
export function conflictsAtPresentListConstraints(
  atom: Atom,
  spend: (units?: number) => void,
  depth = 0,
  final = false,
): boolean {
  spend();
  if (depth > limits.depth) fail("limit", "CUE list constraint nesting limit exceeded", present(atom.sources[0]));

  const conflicts = (child: Choice) =>
    child.branches.length > 0 &&
    child.branches.every((item) => conflictsAtPresentListConstraints(item, spend, depth + 1, final));

  if (atom.kind === "list") {
    let mode: ConstraintCheck = depth < 2 ? "present" : "nested";
    if (final) mode = "final";

    return violatesPresentListConstraints(atom, spend, mode, depth) || atom.prefix.some(conflicts);
  }

  if (atom.kind === "struct") {
    for (const field of atom.fields.values()) {
      spend();
      if (field.presence !== "optional" && conflicts(field.value)) return true;
    }
  }

  return false;
}

/** A definition can be valid alone but have a pending validator that prunes an enclosing choice. */
export function pendingDefinitionValidator(value: Choice, budget: Budget): boolean {
  const span = present(value.sources[0]);
  const spend = (units?: number) => {
    budget.consume(span, units);
  };

  return value.branches.some(
    (branch) =>
      conflictsAtPresentListConstraints(branch, spend) && !conflictsAtPresentListConstraints(branch, spend, 0, true),
  );
}

export function definitionNeedsBranchEvaluation(atom: Atom, budget: Budget, depth = 0): boolean {
  if (atom.kind === "scalar" || atom.kind === "recursive") return false;

  const span = present(atom.sources[0]);
  budget.consume(span);
  if (depth > limits.depth) fail("limit", "CUE nested definition depth limit exceeded", span);

  const nested = (choice: Choice) =>
    choice.branches.some((branch) => definitionNeedsBranchEvaluation(branch, budget, depth + 1));
  if (atom.kind === "list") return atom.prefix.some(nested);

  for (const [key, definition] of atom.definitions ?? []) {
    if (atom.hiddenConstraints?.get(key) === "optional") continue;

    if (pendingDefinitionValidator(definition, budget) || nested(definition)) return true;
  }

  for (const field of atom.fields.values()) {
    if (field.presence !== "optional" && nested(field.value)) return true;
  }

  return false;
}
