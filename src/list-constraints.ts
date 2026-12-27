import { fail, limits, present } from "./ast.js";
import { violatesPresentListLength } from "./list-length.js";
import { authoredUniqueness, keyStability } from "./unique-items.js";
import type { Atom, Choice, List } from "./value.js";

export function violatesPresentListConstraints(list: List, spend: (units?: number) => void, direct = true): boolean {
  if (direct && violatesPresentListLength(list)) return true;

  if (list.uniqueItems !== true) return false;

  const result = authoredUniqueness(list, (units) => {
    spend(units);
    return true;
  });

  return result.kind === "duplicate" && (direct || result.stability !== keyStability.provisional);
}

/** CUE can defer nested composite conflicts even when it prunes duplicate scalar values. */
export function conflictsAtPresentListConstraints(atom: Atom, spend: (units?: number) => void, depth = 0): boolean {
  spend();
  if (depth > limits.depth) fail("limit", "CUE list constraint nesting limit exceeded", present(atom.sources[0]));

  const conflicts = (child: Choice) =>
    child.branches.length > 0 &&
    child.branches.every((item) => conflictsAtPresentListConstraints(item, spend, depth + 1));

  if (atom.kind === "list") {
    return violatesPresentListConstraints(atom, spend, depth < 2) || atom.prefix.some(conflicts);
  }

  if (atom.kind === "struct") {
    for (const field of atom.fields.values()) {
      spend();
      if (field.presence !== "optional" && conflicts(field.value)) return true;
    }
  }

  return false;
}
