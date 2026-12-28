import { sameStringLimit } from "./ordering.js";
import { sameStringTests } from "./string-tests.js";
import { fail, limits, present } from "./ast.js";
import { sameListNeedles } from "./list-equality.js";
import { sameListMatches } from "./list-match.js";
import { sameListLength } from "./list-length.js";
import type { Span } from "./ast.js";
import { sameDefinitions } from "./value.js";
import type { Atom, Budget, Choice, Limit } from "./value.js";

function sameLimit(left: Limit | undefined, right: Limit | undefined): boolean {
  return left === right || (left !== undefined && right?.value === left.value && right.inclusive === left.inclusive);
}

/** Compare normalized alternatives, optionally ignoring constraints on fields and elements that are not present. */
export function sameAlternative(
  left: Atom,
  right: Atom,
  budget: Budget,
  span: Span,
  mode: "constraints" | "declaredFields",
  depth = 0,
): boolean {
  budget.consume(span);
  if (depth > limits.depth) {
    fail("limit", "CUE alternative equivalence exceeds the nesting limit", span);
  }

  if (left === right) {
    return true;
  }

  if (left.kind === "recursive") return right.kind === "recursive" && left.definition === right.definition;

  if (left.kind === "scalar" && right.kind === "scalar") {
    budget.consume(span, (left.labelKeys?.length ?? 0) * (right.labelKeys?.length ?? 0));
    if (
      left.type !== right.type ||
      left.labelKeys?.length !== right.labelKeys?.length ||
      left.labelKeys?.some((binding) => right.labelKeys?.includes(binding) !== true) === true
    ) {
      return false;
    }

    if ("literal" in left || "literal" in right) {
      const units =
        typeof left.literal === "string" && typeof right.literal === "string"
          ? Math.min(left.literal.length, right.literal.length)
          : 0;
      budget.consume(span, Math.ceil(units / 32));

      return left.literal === right.literal;
    }

    const spend = (units: number) => {
      budget.consume(span, units);
    };

    return (
      sameLimit(left.lower, right.lower) &&
      sameLimit(left.upper, right.upper) &&
      sameStringLimit(left.stringLower, right.stringLower, spend) &&
      sameStringLimit(left.stringUpper, right.stringUpper, spend) &&
      sameStringTests(left.stringTests, right.stringTests, spend) &&
      left.regex?.length === right.regex?.length &&
      (left.regex?.every(({ expression }, index) => {
        budget.consume(span, 1 + Math.ceil(expression.source.length / 32));

        return expression.source === right.regex?.[index]?.expression.source;
      }) ??
        true)
    );
  }

  const sameChild = (a: Choice | undefined, b: Choice | undefined) => {
    budget.consume(span);
    if (a === b) {
      return true;
    }

    if (!a || !b) {
      return false;
    }

    if (mode === "declaredFields") {
      const sameMembers = (x: readonly Atom[], y: readonly Atom[]) => {
        const coveredBy = (members: readonly Atom[], candidates: readonly Atom[]) =>
          members.every((member) =>
            candidates.some((candidate) => sameAlternative(member, candidate, budget, span, mode, depth + 1)),
          );

        return coveredBy(x, y) && coveredBy(y, x);
      };
      const defaultA = a.defaults;
      const defaultB = b.defaults;

      return (
        (defaultA === undefined || defaultB === undefined || sameMembers(defaultA, defaultB)) &&
        sameMembers(a.branches, b.branches)
      );
    }

    if (a.branches.length !== b.branches.length) {
      return false;
    }

    if (a.branches.length <= 1) {
      const first = a.branches[0];

      return first === undefined || sameAlternative(first, present(b.branches[0]), budget, span, mode, depth + 1);
    }

    if (
      a.unresolvedDefaults !== b.unresolvedDefaults ||
      a.patternDefaults !== b.patternDefaults ||
      a.nestedDefaults !== b.nestedDefaults ||
      a.groupedDefaultMarks !== b.groupedDefaultMarks ||
      a.unresolvedListDefaults !== b.unresolvedListDefaults ||
      a.disjunctiveConjuncts?.count !== b.disjunctiveConjuncts?.count ||
      a.disjunctiveConjuncts?.marked !== b.disjunctiveConjuncts?.marked
    ) {
      return false;
    }

    budget.consume(
      span,
      a.branches.length +
        (a.defaults?.length ?? 0) +
        (b.defaults?.length ?? 0) +
        (a.lastMarked?.length ?? 0) +
        (b.lastMarked?.length ?? 0) +
        (a.pendingListDefaults?.length ?? 0) +
        (b.pendingListDefaults?.length ?? 0),
    );
    const defaultA = new Set(a.defaults);
    const defaultB = new Set(b.defaults);
    const lastA = new Set(a.lastMarked);
    const lastB = new Set(b.lastMarked);
    const pendingA = new Set(a.pendingListDefaults);
    const pendingB = new Set(b.pendingListDefaults);
    if (defaultA.size !== defaultB.size || lastA.size !== lastB.size || pendingA.size !== pendingB.size) {
      return false;
    }

    const sharedA = a.disjunctiveConjuncts?.commonDefault;
    const sharedB = b.disjunctiveConjuncts?.commonDefault;
    if (
      sharedA !== sharedB &&
      (!sharedA || !sharedB || !sameAlternative(sharedA, sharedB, budget, span, mode, depth + 1))
    ) {
      return false;
    }

    return a.branches.every((branch, index) => {
      const other = present(b.branches[index]);

      return (
        defaultA.has(branch) === defaultB.has(other) &&
        lastA.has(branch) === lastB.has(other) &&
        pendingA.has(branch) === pendingB.has(other) &&
        sameAlternative(branch, other, budget, span, mode, depth + 1)
      );
    });
  };

  if (left.kind === "list" && right.kind === "list") {
    const matchingTail =
      mode === "constraints"
        ? sameChild(left.rest, right.rest)
        : (left.rest === undefined) === (right.rest === undefined);

    return (
      (mode === "declaredFields" || left.sliceOrigin === right.sliceOrigin) &&
      sameListLength(left.lengthBounds, right.lengthBounds) &&
      left.uniqueItems === right.uniqueItems &&
      left.sortedStrings === right.sortedStrings &&
      sameListMatches(left.matches, right.matches, sameChild) &&
      sameListNeedles(left.contains, right.contains, (units) => {
        budget.consume(span, units);
      }) &&
      left.prefix.length === right.prefix.length &&
      matchingTail &&
      left.prefix.every((item, index) => sameChild(item, present(right.prefix[index])))
    );
  }

  if (
    left.kind !== "struct" ||
    right.kind !== "struct" ||
    left.closed !== right.closed ||
    left.hasEllipsis !== right.hasEllipsis ||
    left.conditionalGuard?.name !== right.conditionalGuard?.name ||
    left.conditionalGuard?.regular !== right.conditionalGuard?.regular ||
    !sameChild(left.conditionalGuard?.domain, right.conditionalGuard?.domain) ||
    left.deferredConditionalFields !== right.deferredConditionalFields ||
    left.fields.size !== right.fields.size ||
    !sameDefinitions(left, right, sameChild)
  ) {
    return false;
  }

  if (
    mode === "constraints" &&
    (left.labelRules !== right.labelRules ||
      left.labelClosures !== right.labelClosures ||
      !sameChild(left.pattern, right.pattern))
  ) {
    return false;
  }

  for (const [key, field] of left.fields) {
    budget.consume(span, 1 + Math.ceil(key.length / 32));
    const other = right.fields.get(key);
    if (
      other?.presence !== field.presence ||
      field.references !== undefined ||
      other.references !== undefined ||
      !sameChild(field.value, other.value)
    ) {
      return false;
    }
  }

  return true;
}
