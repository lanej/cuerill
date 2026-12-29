import { fail, limits, present } from "./ast.js";
import type { Span } from "./ast.js";
import { builtinOperand } from "./builtins.js";
import { conflictsAtPresentListConstraints, violatesPresentListConstraints } from "./list-constraints.js";
import { matchesList } from "./list-match.js";
import { numericListRange, reduceNumericList } from "./stdlib-list-numeric.js";
import { authoredStringOrder, compareListStrings } from "./string-list-order.js";
import { authoredMembership, authoredUniqueness, listNeedle } from "./list-equality.js";
import { choice, joinSources, viable } from "./value.js";
import type { Atom, Budget, Choice, Constraint, List } from "./value.js";

function integer(atom: Atom | undefined): number | undefined {
  if (atom?.kind !== "scalar" || atom.type !== "int") return undefined;
  if (typeof atom.literal === "bigint") {
    fail("unsupported", "CUE standard-library count exceeds the supported JavaScript range", present(atom.sources[0]));
  }

  return typeof atom.literal === "number" ? atom.literal : undefined;
}

function flatten(
  prefix: readonly Choice[],
  remaining: number,
  output: Choice[],
  budget: Budget,
  span: Span,
  depth = 0,
): boolean {
  if (depth > limits.depth) fail("limit", "CUE list.FlattenN nesting limit exceeded", span);

  for (const item of prefix) {
    budget.consume(span);
    const selected = builtinOperand(item, budget, span);
    if (remaining !== 0 && selected?.kind === "list" && selected.lengthBounds?.withoutShape !== true) {
      if (
        violatesPresentListConstraints(selected, (units) => {
          budget.consume(span, units);
        }) ||
        !flatten(selected.prefix, remaining < 0 ? remaining : remaining - 1, output, budget, span, depth + 1)
      ) {
        return false;
      }
    } else {
      output.push(selected ? choice(selected) : item);
    }
  }

  return true;
}

type StringLiteral = Constraint & { readonly literal: string };

function stringItems(list: List, budget: Budget, span: Span): StringLiteral[] | undefined {
  const items: StringLiteral[] = [];
  for (const item of list.prefix) {
    budget.consume(span);
    const selected = builtinOperand(item, budget, span);
    if (selected?.kind !== "scalar" || typeof selected.literal !== "string") return undefined;

    items.push({ ...selected, literal: selected.literal });
  }

  return items;
}

const arities = new Map<string, number>([
  ["Avg", 1],
  ["Concat", 1],
  ["Contains", 2],
  ["Drop", 2],
  ["FlattenN", 2],
  ["IsSortedStrings", 1],
  ["Max", 1],
  ["MaxItems", 2],
  ["Min", 1],
  ["MinItems", 2],
  ["Product", 1],
  ["Range", 3],
  ["Repeat", 2],
  ["Reverse", 1],
  ["Slice", 3],
  ["SortStrings", 1],
  ["Sum", 1],
  ["Take", 2],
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
  const arity = arities.get(name);
  if (arity === undefined) fail("unsupported", `Unsupported CUE list function ${name}`, span);

  let sources: readonly Span[] = [span];
  for (const argument of args) {
    budget.consume(span);
    if (argument) sources = joinSources(sources, argument.sources);
  }

  const bottom: Choice = { branches: [], sources };
  const boolean = (literal: boolean) => choice({ kind: "scalar", type: "bool", literal, sources });
  const list = (prefix: readonly Choice[]) => choice({ kind: "list", prefix, rest: undefined, sources });
  const first = args[0];
  const spend = (units: number) => {
    budget.consume(span, units);
    return true;
  };
  if (name === "Contains" && args.length === 1) {
    if (!first) return bottom;

    return choice({
      kind: "list",
      prefix: [],
      rest: choice({ kind: "scalar", type: "any", sources }),
      lengthBounds: { minimum: 0, maximum: Infinity, withoutShape: true },
      contains: [listNeedle(first, span, spend)],
      sources,
    });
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

  if ((name === "MinItems" || name === "MaxItems") && args.length === 1) {
    const bound = integer(first);
    if (bound === undefined) return bottom;

    return choice({
      kind: "list",
      prefix: [],
      rest: choice({ kind: "scalar", type: "any", sources }),
      lengthBounds: {
        minimum: name === "MinItems" ? Math.max(0, bound) : 0,
        maximum: name === "MaxItems" ? bound : Infinity,
        withoutShape: true,
      },
      sources,
    });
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
  switch (name) {
    case "Avg":
    case "Max":
    case "Min":
    case "Product":
    case "Sum":
      return reduceNumericList(name, prefix, sources, span, budget) ?? bottom;
    case "MinItems":
      return count === undefined ? bottom : boolean(prefix.length >= count);
    case "MaxItems":
      return count === undefined ? bottom : boolean(prefix.length <= count);
    case "Take":
    case "Drop": {
      if (count === undefined || count < 0) return bottom;

      const split = Math.min(prefix.length, count);
      budget.consume(span, name === "Take" ? split : prefix.length - split);
      return list(name === "Take" ? prefix.slice(0, split) : prefix.slice(split));
    }
    case "Slice":
      if (count === undefined || end === undefined || count < 0 || end < count || end > prefix.length) return bottom;

      budget.consume(span, end - count);
      return list(prefix.slice(count, end));
    case "Reverse":
      budget.consume(span, prefix.length);
      return list([...prefix].reverse());
    case "Repeat": {
      if (count === undefined || count < 0) return bottom;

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
        if (nested?.kind !== "list" || nested.lengthBounds?.withoutShape === true) return bottom;

        budget.consume(span, nested.prefix.length);
        for (const element of nested.prefix) output.push(element);
      }
      return list(output);
    }
    case "FlattenN": {
      if (count === undefined) return bottom;

      const output: Choice[] = [];

      return flatten(prefix, count, output, budget, span) ? list(output) : bottom;
    }
    case "IsSortedStrings": {
      const result = authoredStringOrder(first, (units) => {
        budget.consume(span, units);
        return true;
      });
      if (result.kind === "incomplete" || result.kind === "type") return bottom;

      return boolean(result.kind === "sorted");
    }
    case "SortStrings": {
      const items = stringItems(first, budget, span);
      if (!items) return bottom;

      const order = (a: StringLiteral, b: StringLiteral) =>
        present(
          compareListStrings(a.literal, b.literal, (units) => {
            budget.consume(span, units);
            return true;
          }),
        );

      return list(items.sort(order).map(choice));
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
