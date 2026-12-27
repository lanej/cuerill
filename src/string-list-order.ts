import { present } from "./ast.js";
import { stringOrder } from "./comparison.js";
import { choice, meet, presentOperandBranches } from "./value.js";
import type { Atom, Budget, Choice, List } from "./value.js";

type Spend = (units: number) => boolean;

type StringOrderResult =
  | { readonly kind: "sorted" | "limit" }
  | { readonly kind: "descending" | "type" | "incomplete"; readonly index: number };

const sorted: StringOrderResult = { kind: "sorted" };
const limit: StringOrderResult = { kind: "limit" };
const stopOrder = new Error("String ordering work stopped");

export function compareListStrings(left: string, right: string, spend: Spend): number | undefined {
  return spend(1 + Math.ceil(Math.min(left.length, right.length) / 32)) ? stringOrder(left, right) : undefined;
}

function checkOrder<T>(
  items: readonly T[],
  read: (item: T) => string | null | undefined,
  spend: Spend,
): StringOrderResult {
  let previous: string | undefined;
  let descending: StringOrderResult | undefined;
  try {
    for (let index = 0; index < items.length; index++) {
      if (!spend(1)) return limit;

      const next = read(present(items[index]));
      // CUE resolves the string list before deciding whether its order is valid.
      if (next === null) return { kind: "type", index };

      if (next === undefined) return { kind: "incomplete", index };

      if (previous !== undefined && !descending) {
        const order = compareListStrings(previous, next, spend);
        if (order === undefined) return limit;

        if (order > 0) descending = { kind: "descending", index };
      }

      previous = next;
    }
  } catch (error) {
    if (error !== stopOrder) throw error;

    return limit;
  }

  return descending ?? sorted;
}

function canBeString(atom: Atom): boolean {
  return atom.kind === "scalar" && (atom.type === "string" || atom.type === "any");
}

function authoredString(item: Choice, spend: Spend): string | null | undefined {
  const candidates = presentOperandBranches(item, (units = 1) => {
    if (!spend(units)) throw stopOrder;
  });
  const first = candidates[0];
  const text = first?.kind === "scalar" ? first.literal : undefined;
  if (typeof text !== "string") {
    return item.branches.some(canBeString) ? undefined : null;
  }

  for (let index = 1; index < candidates.length; index++) {
    const candidate = present(candidates[index]);
    if (candidate.kind !== "scalar" || typeof candidate.literal !== "string") return undefined;

    if (!spend(1 + Math.ceil(Math.min(candidate.literal.length, text.length) / 32))) throw stopOrder;

    if (candidate.literal !== text) return undefined;
  }

  return text;
}

export function authoredStringOrder(list: List, spend: Spend): StringOrderResult {
  return checkOrder(list.prefix, (item) => authoredString(item, spend), spend);
}

export function dataStringOrder(items: readonly unknown[], spend: Spend): StringOrderResult {
  return checkOrder(items, (item) => (typeof item === "string" ? item : null), spend);
}

function fixedString(value: Choice): boolean {
  const first = value.branches[0];

  return value.branches.length === 1 && first?.kind === "scalar" && typeof first.literal === "string";
}

export function fixedStringOrder(list: List): boolean {
  return list.rest === undefined && list.prefix.every(fixedString);
}

export function permanentStringConflict(list: List, result: StringOrderResult): boolean {
  return (
    result.kind === "type" ||
    (result.kind === "descending" &&
      fixedString(present(list.prefix[result.index - 1])) &&
      fixedString(present(list.prefix[result.index])))
  );
}

export function sortedListElements(list: List, budget: Budget): Pick<List, "prefix" | "rest"> {
  const strings = choice({ kind: "scalar", type: "string", sources: list.sources });

  return {
    prefix: list.prefix.map((item) => meet(item, strings, budget)),
    rest: list.rest === undefined ? undefined : meet(list.rest, strings, budget),
  };
}
