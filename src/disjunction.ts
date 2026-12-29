import { fail, limits } from "./ast.js";
import type { Span } from "./ast.js";
import { sameAlternative } from "./equivalence.js";
import { conflictsAtPresentListConstraints } from "./list-constraints.js";
import { viable } from "./value.js";
import type { Atom, Budget, Choice } from "./value.js";

export interface ScalarAlternativePlan {
  readonly alternatives: readonly Alternative[];
  readonly hasMarks: boolean;
  readonly filter?: Choice;
}

export interface Alternative {
  readonly value: Choice;
  readonly marked: boolean;
  readonly span: Span;
}

function inheritedDefaults(
  value: Choice,
  span: Span,
  budget: Budget,
): { selected?: readonly Atom[]; pending?: readonly Atom[] } {
  if (!value.defaults || value.branches.length <= 1) {
    return {};
  }

  const presentBranches: Atom[] = [];
  const pending: Atom[] = [];
  for (const branch of value.branches) {
    const conflicts = conflictsAtPresentListConstraints(branch, (units) => {
      budget.consume(span, units);
    });
    (conflicts ? pending : presentBranches).push(branch);
  }

  const first = presentBranches[0];
  if (!first || presentBranches.every((branch) => sameAlternative(first, branch, budget, span, "constraints"))) {
    // A group that collapses to one present alternative has no preference to pass outward.
    return pending.length > 0 ? { pending } : {};
  }

  if (presentBranches.every((branch) => sameAlternative(first, branch, budget, span, "declaredFields"))) {
    fail(
      "unsupported",
      "Inheriting a CUE default from equivalent shapes with distinct constraints or provenance is unsupported",
      span,
    );
  }

  return { selected: value.defaults };
}

export function combineAlternatives(
  alternatives: Iterable<Alternative>,
  hasMarks: boolean,
  sources: readonly Span[],
  budget: Budget,
  visit?: (value: Choice, surviving: readonly Atom[], span: Span) => void,
): Choice {
  const branches: Atom[] = [];
  const defaults: Atom[] = [];
  const pendingListDefaults: Atom[] = [];
  let scalarAlternatives: Alternative[] | undefined = [];
  let unresolvedListDefaults = false;
  let nested = false;
  let groupedDefaultMarks = false;
  let conjoinedDefaults: Choice["conjoinedDefaults"];
  let unresolved = false;
  let patternDefaults: Choice["patternDefaults"];
  let conjunctCount = 0;
  let markedConjunct = false;
  let importClosure: Choice["importClosure"];
  for (const alternative of alternatives) {
    const { value, marked, span } = alternative;
    budget.consume(span);
    groupedDefaultMarks ||= value.defaults !== undefined || value.groupedDefaultMarks === true;
    if (scalarAlternatives !== undefined) {
      budget.consume(span, value.branches.length);
      if (
        value.scalarAlternativePlan !== undefined ||
        (value.groupedDefaultMarks !== true &&
          value.unresolvedDefaults !== true &&
          value.conjoinedDefaults === undefined &&
          value.patternDefaults === undefined &&
          value.branches.every((branch) => branch.kind === "scalar" && branch.labelTerms === undefined))
      ) {
        scalarAlternatives.push(alternative);
      } else {
        scalarAlternatives = undefined;
      }
    }

    const surviving = value.branches.filter((atom) => viable(atom, budget));
    visit?.(value, surviving, span);
    if (surviving.length > 0 && value.importClosure !== undefined) {
      importClosure =
        importClosure === undefined || importClosure === value.importClosure ? value.importClosure : "merged";
    }

    branches.push(...surviving);
    const inheritance = marked || !hasMarks ? inheritedDefaults(value, span, budget) : {};
    const inherited = inheritance.selected;
    for (const pending of [...(value.pendingListDefaults ?? []), ...(inheritance.pending ?? [])]) {
      if (surviving.includes(pending) && !pendingListDefaults.includes(pending)) pendingListDefaults.push(pending);
    }
    unresolvedListDefaults ||= surviving.length > 0 && value.unresolvedListDefaults === true;
    unresolved ||= surviving.length > 0 && value.unresolvedDefaults === true;
    if (surviving.length > 0 && conjoinedDefaults !== "competing") {
      conjoinedDefaults = value.conjoinedDefaults ?? conjoinedDefaults;
    }

    if (surviving.length > 0 && value.disjunctiveConjuncts) {
      conjunctCount = Math.max(conjunctCount, value.disjunctiveConjuncts.count);
      markedConjunct ||= value.disjunctiveConjuncts.marked;
    }

    const state = value.patternDefaults;
    if (
      surviving.length > 0 &&
      state !== undefined &&
      (patternDefaults === undefined || state === "ambiguous" || (state === "marked" && patternDefaults === "unmarked"))
    ) {
      patternDefaults = state;
    }

    if (marked || (!hasMarks && inherited !== undefined)) {
      nested ||= inherited !== undefined;
      defaults.push(...(inherited ?? surviving).filter((atom) => surviving.includes(atom)));
    }

    if (branches.length > limits.alternatives) {
      fail("limit", "Too many disjunction alternatives", span);
    }
  }

  const result: Choice = {
    branches,
    sources,
    foldMayDefer: true,
    ...(defaults.length > 0 ? { defaults } : {}),
    ...(nested ? { nestedDefaults: true } : {}),
    ...(groupedDefaultMarks ? { groupedDefaultMarks: true } : {}),
    ...(groupedDefaultMarks && scalarAlternatives !== undefined
      ? {
          scalarAlternativePlan: { alternatives: scalarAlternatives, hasMarks },
        }
      : {}),
    ...(unresolved ? { unresolvedDefaults: true } : {}),
    ...(conjoinedDefaults === undefined ? {} : { conjoinedDefaults }),
    ...(pendingListDefaults.length > 0 ? { pendingListDefaults } : {}),
    ...(unresolvedListDefaults ? { unresolvedListDefaults: true } : {}),
    ...(patternDefaults !== undefined ? { patternDefaults } : {}),
    ...(importClosure !== undefined ? { importClosure } : {}),
    ...(conjunctCount > 1
      ? {
          disjunctiveConjuncts: {
            count: conjunctCount,
            marked: markedConjunct || defaults.length > 0,
          },
        }
      : {}),
  };
  return result;
}
