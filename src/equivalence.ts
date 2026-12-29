import { sameLabelTerm } from "./label-binding.js";
import { sameScalar } from "./numeric.js";
import { sameStringLimit } from "./ordering.js";
import { sameStringTests } from "./string-tests.js";
import type { LabelMatcher } from "./label.js";
import { fail, limits, present } from "./ast.js";
import { sameListNeedles } from "./list-equality.js";
import { sameListMatches } from "./list-match.js";
import { sameListLength } from "./list-length.js";
import type { Span } from "./ast.js";
import { sameDefinitions } from "./value.js";
import type { Atom, Budget, Choice, Limit, Struct } from "./value.js";

function sameLimit(left: Limit | undefined, right: Limit | undefined): boolean {
  return left === right || (left !== undefined && right !== undefined && sameScalar(right.value, left.value) && right.inclusive === left.inclusive);
}

function sameFinalLabels(
  left: Struct,
  right: Struct,
  sameChild: (a: Choice | undefined, b: Choice | undefined) => boolean,
  spend: (units?: number) => void,
): boolean {
  function sameArray<T>(
    a: readonly T[] | undefined,
    b: readonly T[] | undefined,
    equal: (first: T, second: T) => boolean,
  ): boolean {
    return (
      a === b ||
      (a !== undefined &&
        b !== undefined &&
        a.length === b.length &&
        a.every((first, index) => {
          spend();
          return equal(first, present(b[index]));
        }))
    );
  }

  function sameMatcher(a: LabelMatcher, b: LabelMatcher): boolean {
    if (a === b || (a.kind === "all" && b.kind === "all")) return true;
    if (!("text" in a) || !("text" in b) || a.kind !== b.kind) return false;

    spend(1 + Math.ceil(Math.min(a.text.length, b.text.length) / 32));
    return a.text === b.text;
  }

  return (
    sameArray(left.labelRules, right.labelRules, (a, b) =>
      a.bindings === b.bindings && sameMatcher(a.matcher, b.matcher) && sameChild(a.value, b.value),
    ) &&
    sameArray(left.labelClosures, right.labelClosures, (a, b) => {
      if (a.fields.size !== b.fields.size || !sameArray(a.matchers, b.matchers, sameMatcher)) return false;

      for (const key of a.fields.keys()) {
        spend(1 + Math.ceil(key.length / 32));
        if (!b.fields.has(key)) return false;
      }

      return true;
    })
  );
}

/** Compare normalized alternatives, optionally ignoring constraints on fields and elements that are not present. */
export function sameAlternative(
  left: Atom,
  right: Atom,
  budget: Budget,
  span: Span,
  mode: "constraints" | "declaredFields" | "final" | "orderedProducts" | "crossedProducts" | "partialProducts",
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
    budget.consume(span, (left.labelTerms?.length ?? 0) * (right.labelTerms?.length ?? 0));
    const compares = (a: typeof left.labelTerms, b: typeof right.labelTerms) =>
      a === undefined ||
      a.every((term) => b?.some((other) => sameLabelTerm(term, other, (units) => {
        budget.consume(span, units);
      })) === true);
    if (
      left.type !== right.type ||
      left.labelTerms?.length !== right.labelTerms?.length ||
      !compares(left.labelTerms, right.labelTerms) ||
      !compares(right.labelTerms, left.labelTerms)
    ) {
      return false;
    }

    if ("literal" in left || "literal" in right) {
      if ((mode === "orderedProducts" || mode === "crossedProducts" || mode === "partialProducts") && (
        left.numberText !== right.numberText || left.derivedNumberSpelling !== right.derivedNumberSpelling
      )) {
        return false;
      }

      const units =
        typeof left.literal === "string" && typeof right.literal === "string"
          ? Math.min(left.literal.length, right.literal.length)
          : 0;
      budget.consume(span, Math.ceil(units / 32));

      return sameScalar(left.literal, right.literal);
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
      (left.regex?.every(({ expression, negated }, index) => {
        budget.consume(span, 1 + Math.ceil(expression.source.length / 32));

        const other = right.regex?.[index];
        return expression.source === other?.expression.source && negated === other.negated;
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

    if (mode === "orderedProducts" || mode === "crossedProducts" || mode === "partialProducts") {
      if (mode === "partialProducts" && a.branches.length > 1 && b.branches.length > 1) {
        budget.consume(span, a.branches.length + b.branches.length);
        const scalar = (atom: Atom) => atom.kind === "scalar" && atom.labelTerms === undefined;
        return a.branches.every(scalar) && b.branches.every(scalar);
      }

      const first = orderedLiteralProducts(a, budget, span, depth + 1);
      const second = orderedLiteralProducts(b, budget, span, depth + 1);
      if (first === undefined || second === undefined) return false;

      if (first.length !== second.length) return false;

      if (mode === "crossedProducts" || mode === "partialProducts") {
        return first.every((item) =>
          second.some((other) => sameAlternative(item, other, budget, span, mode, depth + 1)),
        );
      }

      return first.every((item, index) => sameAlternative(item, present(second[index]), budget, span, mode, depth + 1));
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
      a.conjunctDefaultGroups?.length !== b.conjunctDefaultGroups?.length ||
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
        (a.conjunctDefaultGroups?.every((group, index) => group.has(branch) === b.conjunctDefaultGroups?.[index]?.has(other)) ?? true) &&
        sameAlternative(branch, other, budget, span, mode, depth + 1)
      );
    });
  };

  if (left.kind === "list" && right.kind === "list") {
    if ((mode === "orderedProducts" || mode === "crossedProducts" || mode === "partialProducts") && (
      left.lengthBounds !== undefined || right.lengthBounds !== undefined ||
      left.uniqueItems === true || right.uniqueItems === true ||
      left.sortedStrings === true || right.sortedStrings === true ||
      left.contains !== undefined || right.contains !== undefined ||
      left.matches !== undefined || right.matches !== undefined
    )) {
      return false;
    }

    const matchingTail =
      mode !== "declaredFields"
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
    left.generatedClosure !== right.generatedClosure ||
    left.conditionalGuards?.size !== right.conditionalGuards?.size ||
    left.deferredConditionalFields !== right.deferredConditionalFields ||
    left.fields.size !== right.fields.size ||
    !sameDefinitions(left, right, sameChild)
  ) {
    return false;
  }

  if ((mode === "orderedProducts" || mode === "crossedProducts" || mode === "partialProducts") && (!ordinaryProduct(left) || !ordinaryProduct(right) ||
    left.recursivelyClosed !== right.recursivelyClosed)) {
    return false;
  }

  for (const [name, guard] of left.conditionalGuards ?? []) {
    const other = right.conditionalGuards?.get(name);
    if (other?.regular !== guard.regular || other.ordered !== guard.ordered || !sameChild(guard.domain, other.domain)) return false;
  }

  if (mode !== "declaredFields" && !sameChild(left.pattern, right.pattern)) return false;
  if (mode === "constraints" && (left.labelRules !== right.labelRules || left.labelClosures !== right.labelClosures)) {
    return false;
  }
  if (mode === "final" && !sameFinalLabels(left, right, sameChild, (units) => budget.consume(span, units))) {
    return false;
  }

  for (const [key, field] of left.fields) {
    budget.consume(span, 1 + Math.ceil(key.length / 32));
    const other = right.fields.get(key);
    if (
      other?.presence !== field.presence ||
      (other.defaultedGuard !== field.defaultedGuard && !sameChild(other.defaultedGuard, field.defaultedGuard)) ||
      field.references !== undefined ||
      other.references !== undefined ||
      !sameChild(field.value, other.value)
    ) {
      return false;
    }
  }

  return true;
}

export function finiteStructProduct(atom: Atom, budget: Budget, depth: number): boolean {
  const span = present(atom.sources[0]);
  budget.consume(span);
  if (depth > limits.depth) fail("limit", "CUE alternative equivalence exceeds the nesting limit", span);

  if (atom.kind === "scalar") return true;

  const finite = (value: Choice) => {
    if (value.branches.length === 1) return finiteStructProduct(present(value.branches[0]), budget, depth + 1);

    budget.consume(span, value.branches.length);
    return value.branches.every((item) => item.kind === "scalar" && "literal" in item && item.labelTerms === undefined);
  };

  if (atom.kind === "struct") {
    if (!ordinaryProduct(atom)) return false;

    for (const field of atom.fields.values()) {
      if (field.references !== undefined || !finite(field.value)) return false;
    }

    return true;
  }

  return atom.kind === "list" && atom.prefix.every(finite) && (atom.rest === undefined || finite(atom.rest));
}

function ordinaryProduct(atom: Struct): boolean {
  return atom.definitions === undefined && atom.hiddenConstraints === undefined &&
    atom.conditionalGuards === undefined && atom.deferredConditionalFields !== true &&
    atom.lexicalScopes === undefined && atom.pattern === undefined &&
    atom.labelRules === undefined && atom.labelClosures === undefined;
}

function orderedLiteralProducts(value: Choice, budget: Budget, span: Span, depth: number): readonly Atom[] | undefined {
  if (value.branches.length <= 1) return value.branches;

  if (
    value.unresolvedDefaults === true || value.unresolvedListDefaults === true ||
    value.patternDefaults !== undefined || value.pendingListDefaults !== undefined
  ) {
    return undefined;
  }

  const marked = new Set(value.defaults);
  const alternatives: { atom: Atom; marked: boolean }[] = [];
  for (const atom of value.branches) {
    budget.consume(span);
    if (atom.kind !== "scalar" || !("literal" in atom) || atom.labelTerms !== undefined) return undefined;

    const duplicate = alternatives.find((other) =>
      sameAlternative(atom, other.atom, budget, span, "orderedProducts", depth),
    );
    if (duplicate !== undefined) duplicate.marked ||= marked.has(atom);
    else alternatives.push({ atom, marked: marked.has(atom) });
  }

  // Finalizing a disjunction moves default members to the front in order.
  let preferred = 0;
  for (const [index, alternative] of alternatives.entries()) {
    budget.consume(span);
    if (!alternative.marked) continue;

    alternatives[index] = present(alternatives[preferred]);
    alternatives[preferred++] = alternative;
  }

  return alternatives.map(({ atom }) => atom);
}
