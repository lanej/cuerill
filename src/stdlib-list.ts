import { fail, limits, present } from "./ast.js";
import type { Span } from "./ast.js";
import { pendingCallArgument, readIntegerArgument as integer } from "./call-argument.js";
import { builtinOperand } from "./builtins.js";
import {
  conflictsAtPresentListConstraints,
  listCallPrefix,
  violatesPresentListConstraints,
} from "./list-constraints.js";
import { isListLengthOperator, listLengthConstraint, satisfiesListLength } from "./list-length.js";
import { matchesList } from "./list-match.js";
import { numericListRange, reduceNumericList } from "./stdlib-list-numeric.js";
import { authoredStringOrder, compareListStrings } from "./string-list-order.js";
import { authoredMembership, authoredUniqueness, listMembershipConstraint, listNeedle } from "./list-equality.js";
import { choice, joinSources, viable } from "./value.js";
import type { Atom, Budget, Choice, Constraint, List } from "./value.js";

function flatten(
  prefix: readonly Choice[],
  remaining: number,
  output: Choice[],
  budget: Budget,
  span: Span,
  final: boolean,
  depth = 0,
): boolean {
  if (depth > limits.depth) fail("limit", "CUE list.FlattenN nesting limit exceeded", span);

  for (const item of prefix) {
    budget.consume(span);
    const selected = builtinOperand(item, budget, span);
    if (remaining !== 0 && selected?.kind === "list" && (final || selected.lengthBounds?.withoutShape !== true)) {
      const state = listCallPrefix(
        selected,
        (units) => {
          budget.consume(span, units);
        },
        final,
      );
      if (state === "invalid") return false;

      if (state === "pending") {
        // A nested list with a pending constraint remains one result element.
        output.push(choice(selected));
        continue;
      }

      const levels = remaining < 0 ? remaining : remaining - 1;
      if (!flatten(selected.prefix, levels, output, budget, span, final, depth + 1)) return false;
    } else {
      output.push(selected ? choice(selected) : item);
    }
  }

  return true;
}

type StringLiteral = Constraint & { readonly literal: string };

function stringItems(
  list: List,
  budget: Budget,
  span: Span,
  final: boolean,
): StringLiteral[] | typeof pendingCallArgument | undefined {
  const items: StringLiteral[] = [];
  for (const item of list.prefix) {
    budget.consume(span);
    const selected = builtinOperand(item, budget, span);
    if (
      selected === undefined ||
      (selected.kind === "scalar" &&
        selected.literal === undefined &&
        (selected.type === "string" || selected.type === "any"))
    ) {
      return pendingCallArgument;
    }

    if (
      final &&
      selected.kind === "list" &&
      listCallPrefix(
        selected,
        (units) => {
          budget.consume(span, units);
        },
        true,
      ) === "pending"
    ) {
      return pendingCallArgument;
    }

    if (selected.kind !== "scalar" || typeof selected.literal !== "string") return undefined;

    items.push({ ...selected, literal: selected.literal });
  }

  return items;
}

export type ListTransform = "Concat" | "Drop" | "FlattenN" | "Repeat" | "Reverse" | "Slice" | "SortStrings" | "Take";

export function isListTransform(name: string | undefined): name is ListTransform {
  return (
    name === "Concat" ||
    name === "Drop" ||
    name === "FlattenN" ||
    name === "Repeat" ||
    name === "Reverse" ||
    name === "Slice" ||
    name === "SortStrings" ||
    name === "Take"
  );
}

export function listTransformArity(name: ListTransform): number {
  if (name === "Concat" || name === "Reverse" || name === "SortStrings") return 1;

  return name === "Slice" ? 3 : 2;
}

export function transformLiveList(
  name: ListTransform,
  first: Atom | undefined,
  count: number | undefined,
  end: number | undefined,
  span: Span,
  budget: Budget,
  final = false,
): Choice | typeof pendingCallArgument | undefined {
  if (first?.kind !== "list") return undefined;

  const state = listCallPrefix(
    first,
    (units) => {
      budget.consume(span, units);
    },
    final,
  );
  if (state === "invalid") return undefined;

  if (state === "pending") return pendingCallArgument;

  const result = transformList(name, first, count, end, [span], span, budget, final);
  return typeof result === "object" ? choice({ ...result, generatedList: true }) : result;
}

/** Copied struct elements need their source and destination closure to be modeled together. */
export function checkListTransformOutput(value: Choice, span: Span, budget: Budget, depth = 0): void {
  if (depth > limits.depth) fail("limit", "CUE list transform output exceeds the nesting limit", span);

  for (const atom of value.branches) {
    budget.consume(span);
    if (atom.kind === "struct" || atom.kind === "recursive") {
      fail("unsupported", "A live CUE list transform cannot establish copied struct closure", span);
    }

    if (atom.kind === "list") {
      for (const item of atom.prefix) checkListTransformOutput(item, span, budget, depth + 1);

      if (atom.rest !== undefined) checkListTransformOutput(atom.rest, span, budget, depth + 1);
    }
  }
}

function transformList(
  name: ListTransform,
  first: List,
  count: number | undefined,
  end: number | undefined,
  sources: readonly Span[],
  span: Span,
  budget: Budget,
  final = false,
): List | typeof pendingCallArgument | undefined {
  const { prefix } = first;
  const list = (prefix: readonly Choice[]): List => ({ kind: "list", prefix, rest: undefined, sources });
  switch (name) {
    case "Take":
    case "Drop": {
      if (count === undefined || count < 0) return undefined;

      const split = Math.min(prefix.length, count);
      budget.consume(span, name === "Take" ? split : prefix.length - split);
      return list(name === "Take" ? prefix.slice(0, split) : prefix.slice(split));
    }
    case "Slice":
      if (count === undefined || end === undefined || count < 0 || end < count || end > prefix.length) return undefined;

      budget.consume(span, end - count);
      return list(prefix.slice(count, end));
    case "Reverse":
      budget.consume(span, prefix.length);
      return list([...prefix].reverse());
    case "Repeat": {
      if (count === undefined || count < 0) return undefined;

      if (prefix.length === 0) return list([]);

      if (count > Math.floor(budget.remaining / prefix.length)) {
        fail("limit", "CUE list.Repeat output exceeds the semantic work limit", span);
      }

      budget.consume(span, count * prefix.length);
      const output: Choice[] = [];
      for (let i = 0; i < count; i++) {
        for (const item of prefix) output.push(item);
      }
      return list(output);
    }
    case "Concat": {
      const output: Choice[] = [];
      for (const item of prefix) {
        budget.consume(span);
        const nested = builtinOperand(item, budget, span);
        if (nested === undefined || (nested.kind === "scalar" && nested.type === "any")) return pendingCallArgument;

        if (nested.kind !== "list") return undefined;

        const state = listCallPrefix(
          nested,
          (units) => {
            budget.consume(span, units);
          },
          final,
        );
        if (state === "invalid") return undefined;

        if (state === "pending") return pendingCallArgument;

        budget.consume(span, nested.prefix.length);
        for (const element of nested.prefix) output.push(element);
      }
      return list(output);
    }
    case "FlattenN": {
      if (count === undefined) return undefined;

      const output: Choice[] = [];

      return flatten(prefix, count, output, budget, span, final) ? list(output) : undefined;
    }
    case "SortStrings": {
      const items = stringItems(first, budget, span, final);
      if (typeof items === "symbol") return items;

      if (items === undefined) return undefined;

      const order = (a: StringLiteral, b: StringLiteral) =>
        present(
          compareListStrings(a.literal, b.literal, (units) => {
            budget.consume(span, units);
            return true;
          }),
        );

      return list(items.sort(order).map(choice));
    }
  }
}

const arities = new Map<string, number>([
  ["Avg", 1],
  ["Contains", 2],
  ["IsSortedStrings", 1],
  ["Max", 1],
  ["MaxItems", 2],
  ["Min", 1],
  ["MinItems", 2],
  ["Product", 1],
  ["Range", 3],
  ["Sum", 1],
  ["UniqueItems", 1],
]);

export function callMatchN(args: readonly Choice[], span: Span, budget: Budget): Choice {
  let sources: readonly Span[] = [span];
  for (const argument of args) sources = joinSources(sources, argument.sources);

  const partial = args.length === 2;
  const count = args[partial ? 0 : 1];
  const item = args[partial ? 1 : 2];
  const bottom: Choice = { branches: [], sources };
  if (
    count === undefined ||
    item === undefined ||
    count.branches.length === 0 ||
    item.branches.length === 0 ||
    (!partial && args.length !== 3)
  ) {
    return bottom;
  }

  const requirement = { count, item };
  if (partial) {
    return choice({
      kind: "list",
      prefix: [],
      rest: choice({ kind: "scalar", type: "any", sources }),
      lengthBounds: { minimum: 0, maximum: Infinity, withoutShape: true },
      matches: [requirement],
      sources,
    });
  }

  const operand = present(args[0]);
  const list = builtinOperand(operand, budget, span);
  if (list?.kind !== "list" || list.lengthBounds?.withoutShape === true || !viable(list, budget, 0, new WeakMap())) {
    return bottom;
  }

  const conflict = conflictsAtPresentListConstraints(
    list,
    (units) => {
      budget.consume(span, units);
    },
    0,
    true,
  );
  if (conflict) return bottom;

  return choice({
    kind: "scalar",
    type: "bool",
    literal: matchesList(list.prefix, requirement, budget, span),
    sources,
  });
}

export function callList(name: string, args: readonly (Atom | undefined)[], span: Span, budget: Budget): Choice {
  const transform = isListTransform(name);
  const arity = transform ? listTransformArity(name) : arities.get(name);
  if (arity === undefined) fail("unsupported", `Unsupported CUE list function ${name}`, span);

  let sources: readonly Span[] = [span];
  for (const argument of args) {
    budget.consume(span);
    if (argument) sources = joinSources(sources, argument.sources);
  }

  const bottom: Choice = { branches: [], sources };
  const boolean = (literal: boolean) => choice({ kind: "scalar", type: "bool", literal, sources });
  const first = args[0];
  const spend = (units: number) => {
    budget.consume(span, units);
    return true;
  };
  if (name === "Contains" && args.length === 1) {
    if (!first) return bottom;

    return choice(listMembershipConstraint(first, span, spend));
  }

  if ((name === "UniqueItems" || name === "IsSortedStrings") && args.length === 0) {
    return choice({
      kind: "list",
      prefix: [],
      rest: choice({ kind: "scalar", type: "any", sources }),
      lengthBounds: { minimum: 0, maximum: Infinity, withoutShape: true },
      ...(name === "UniqueItems" ? { uniqueItems: true } : { sortedStrings: true }),
      sources,
    });
  }

  if (name === "Range") {
    return args.length === arity ? (numericListRange(args, sources, span, budget) ?? bottom) : bottom;
  }

  if (isListLengthOperator(name) && args.length === 1) {
    const count = integer(first);

    return count === undefined ? bottom : choice(listLengthConstraint(sources, name, count));
  }

  if (
    args.length !== arity ||
    first?.kind !== "list" ||
    first.lengthBounds?.withoutShape === true ||
    violatesPresentListConstraints(first, (units) => {
      budget.consume(span, units);
    }) ||
    !viable(first, budget, 0, new WeakMap())
  ) {
    return bottom;
  }

  if (
    conflictsAtPresentListConstraints(first, (units) => {
      budget.consume(span, units);
    })
  ) {
    fail("unsupported", "A CUE list call with an invalid nested list constraint requires deferred evaluation", span);
  }

  // These builtins enumerate the list's present entries and discard its open tail.
  const { prefix } = first;
  const count = integer(args[1]);
  const end = integer(args[2]);
  if (transform) {
    const result = transformList(name, first, count, end, sources, span, budget);
    return typeof result === "object" ? choice(result) : bottom;
  }

  switch (name) {
    case "Avg":
    case "Max":
    case "Min":
    case "Product":
    case "Sum":
      return reduceNumericList(name, prefix, sources, span, budget) ?? bottom;
    case "MinItems":
    case "MaxItems":
      return count === undefined ? bottom : boolean(satisfiesListLength(name, prefix.length, count));
    case "IsSortedStrings": {
      const result = authoredStringOrder(first, (units) => {
        budget.consume(span, units);
        return true;
      });
      if (result.kind === "incomplete" || result.kind === "type") return bottom;

      return boolean(result.kind === "sorted");
    }
    case "Contains": {
      const target = args[1];
      if (!target || (target.kind === "scalar" && !("literal" in target))) return bottom;

      const needle = listNeedle(target, span, spend);
      if (needle.text === undefined && needle.invalid !== true) return bottom;

      const result = authoredMembership(first, [needle], spend);
      if (result === "limit") fail("limit", "CUE membership work limit exceeded", span);

      if (result === "unknown") fail("unsupported", "Cannot establish equality for one or more list items", span);

      return boolean(result === "match");
    }

    case "UniqueItems": {
      const result = authoredUniqueness(first, (units) => {
        budget.consume(span, units);
        return true;
      });
      if (result.kind === "limit") fail("limit", "CUE uniqueness work limit exceeded", span);

      if (result.kind === "unknown") {
        fail("unsupported", "Cannot establish uniqueness of the authored list items", span);
      }

      return boolean(result.kind === "unique");
    }
    default:
      return bottom;
  }
}
