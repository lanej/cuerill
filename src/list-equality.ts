import { CueBytes, isByteInput } from "./bytes.js";
import { isExtendedNumber } from "./numeric.js";
import { fail, limits, present } from "./ast.js";
import type { Scalar, Span } from "./ast.js";
import { authoredStringOrder } from "./string-list-order.js";
import { listLengthConstraint, violatesPresentListLength } from "./list-length.js";
import { presentOperandBranches } from "./value.js";
import type { Atom, Choice, Constraint, List } from "./value.js";

type Spend = (units: number, depth: number) => boolean;

type Uniqueness =
  | { readonly kind: "unique" | "unknown" | "limit" }
  | { readonly kind: "duplicate"; readonly index: number; readonly stability: Stability; readonly concrete: boolean };

const unique: Uniqueness = { kind: "unique" };
const unknown: Uniqueness = { kind: "unknown" };
const exhausted: Uniqueness = { kind: "limit" };

export const keyStability = { provisional: 0, final: 1, fixedScalar: 2 } as const;
type Stability = (typeof keyStability)[keyof typeof keyStability];
const keyWorkStopped = new Error("List equality work stopped");

interface Key {
  readonly text: string;
  readonly stability: Stability;
  readonly concrete: boolean;
}

function fieldToken(text: string): string {
  return String(text.length) + ":" + text;
}

function scalarToken(type: string, literal: Scalar): string {
  return type + ":" + fieldToken(String(literal));
}

function itemUniqueness<T>(items: readonly T[], read: (item: T) => Key | undefined, spent: () => boolean): Uniqueness {
  if (items.length < 2) return unique;

  const seen = new Map<string, Key>();
  let unresolved = false;
  let provisional: Extract<Uniqueness, { kind: "duplicate" }> | undefined;
  for (let index = 0; index < items.length; index++) {
    const key = read(present(items[index]));
    if (spent()) return exhausted;

    if (!key) {
      unresolved = true;
      continue;
    }

    const previous = seen.get(key.text);
    if (previous !== undefined) {
      if (previous.stability === keyStability.fixedScalar && key.stability === keyStability.fixedScalar) {
        return { kind: "duplicate", index, stability: keyStability.fixedScalar, concrete: true };
      }

      // CUE considers the later occurrence when deciding whether a duplicate is final.
      const stability = key.stability === keyStability.provisional ? keyStability.provisional : keyStability.final;
      const concrete = previous.concrete && key.concrete;
      if (!provisional || stability > provisional.stability || (concrete && !provisional.concrete)) {
        provisional = { kind: "duplicate", index, stability, concrete };
      }
    }

    if (previous === undefined || previous.stability < key.stability) seen.set(key.text, key);
  }

  return provisional ?? (unresolved ? unknown : unique);
}

interface AuthoredParts {
  readonly parts: string[];
  concrete: boolean;
  problem?: "invalid" | "incomplete";
}

class KeyWork {
  exceeded = false;

  constructor(
    private readonly spend: Spend,
    readonly mode: "unique" | "membership" | "needle" = "unique",
  ) {}

  get membership(): boolean {
    return this.mode === "membership";
  }

  charge(units: number, depth: number): boolean {
    if (this.exceeded || depth > limits.depth || !this.spend(units, depth)) {
      this.exceeded = true;
    }

    return !this.exceeded;
  }

  fieldOrder(names: string[], depth: number): string[] {
    return names.sort((a, b) => {
      if (!this.charge(1 + Math.min(a.length, b.length), depth)) return 0;

      if (a === b) return 0;

      return a < b ? -1 : 1;
    });
  }
}

function authoredScalar(atom: Constraint, work: KeyWork, parts: string[], depth: number): boolean | undefined {
  if ("literal" in atom) {
    const literal = present(atom.literal);
    const text = literal instanceof CueBytes ? literal.data : String(literal);
    if ((typeof literal === "string" || literal instanceof CueBytes || isExtendedNumber(literal)) && !work.charge(1 + text.length, depth)) {
      return undefined;
    }

    parts.push(atom.type + ":" + fieldToken(text));
    return true;
  }

  if (atom.lower || atom.upper || atom.stringLower || atom.stringUpper || atom.regex || atom.stringTests) {
    if (!work.membership) return undefined;

    // Supported needles cannot contain this unresolved symbolic constraint.
    parts.push("!symbolic");
    return false;
  }

  parts.push("kind:", fieldToken(atom.type));
  return false;
}

function authoredKey(value: Choice, work: KeyWork, item: AuthoredParts, depth: number): Stability | undefined {
  if (!work.charge(1, depth)) return undefined;

  let selected: readonly Atom[];
  try {
    selected = presentOperandBranches(value, (units = 1) => {
      if (!work.charge(units, depth)) throw keyWorkStopped;
    });
  } catch (error) {
    if (error !== keyWorkStopped) throw error;

    return undefined;
  }

  const atom = selected[0];
  if (!atom || work.exceeded) return undefined;

  if (selected.length > 1 || (atom.kind === "scalar" && value.branches.length > 1)) {
    const cases = new Map<string, boolean>();
    const selectedSet = new Set(selected);
    const original = new Set<string>();
    let unresolvedOriginal = false;
    let selectedKey: string | undefined;
    for (const option of value.branches) {
      if (!work.charge(1, depth)) return undefined;

      const parts: string[] = [];
      const literal = option.kind === "scalar" ? authoredScalar(option, work, parts, depth) : undefined;
      if (literal === undefined) {
        if (selectedSet.has(option)) return undefined;

        unresolvedOriginal = true;
        continue;
      }

      const key = parts.join("");
      original.add(key);
      if (selectedSet.has(option)) {
        cases.set(key, literal);
        selectedKey = key;
      }
    }

    if (cases.size > 1) {
      item.parts.push("(", ...cases.keys(), ")");
      item.concrete = false;
      return keyStability.provisional;
    }

    const key = present(selectedKey);
    item.parts.push(key);
    const literal = cases.get(key) === true;
    item.concrete &&= literal;
    return literal && original.size === 1 && !unresolvedOriginal ? keyStability.fixedScalar : keyStability.provisional;
  }

  if (atom.kind === "scalar") {
    const literal = authoredScalar(atom, work, item.parts, depth);
    if (literal === undefined) return undefined;

    item.concrete &&= literal;
    return literal ? keyStability.fixedScalar : keyStability.provisional;
  }

  const final = authoredComposite(atom, work, item, depth);
  if (final === undefined) return undefined;

  return final && value.branches.length === 1 ? keyStability.final : keyStability.provisional;
}

function listProblem(depth: number, kind: "invalid" | "incomplete"): "invalid" | "incomplete" {
  // A shaped composite can be compared even if a descendant is incomplete.
  return depth > 0 ? "invalid" : kind;
}

function authoredComposite(
  atom: Exclude<Atom, Constraint>,
  work: KeyWork,
  item: AuthoredParts,
  depth: number,
): boolean | undefined {
  const { parts } = item;
  // CUE can defer the equality of composite entries, even when the present entries are concrete.
  if (atom.kind === "list") {
    if (atom.lengthBounds?.withoutShape === true) {
      item.problem = listProblem(depth, "incomplete");
      return undefined;
    }

    if (violatesPresentListLength(atom)) {
      const couldGrow = atom.rest !== undefined && atom.prefix.length < (atom.lengthBounds?.minimum ?? 0);
      item.problem = listProblem(depth, couldGrow ? "incomplete" : "invalid");
      return undefined;
    }

    if (atom.sortedStrings === true) {
      const order = authoredStringOrder(atom, (units) => work.charge(units, depth));
      if (order.kind === "limit") return undefined;

      if (order.kind !== "sorted") {
        item.problem = listProblem(depth, order.kind === "incomplete" ? "incomplete" : "invalid");
        return undefined;
      }
    }

    if (atom.uniqueItems === true) {
      const unique = checkAuthored(atom, new KeyWork((units, level) => work.charge(units, level)), depth + 1);
      if (unique.kind === "duplicate") {
        const final = unique.concrete && unique.stability !== keyStability.provisional;
        item.problem = listProblem(depth, final ? "invalid" : "incomplete");
        return undefined;
      }

      if (unique.kind !== "unique") return undefined;
    }

    if (atom.contains !== undefined) {
      const contains = matchItems(atom.prefix, atom.contains, work, (entry) => authoredItem(entry, work, depth + 1));
      if (contains === "missing" || contains === "incomplete") {
        item.problem = listProblem(depth, contains === "missing" ? "invalid" : "incomplete");
        return undefined;
      }

      if (contains !== "match") return undefined;
    }

    parts.push("[");
    for (const entry of atom.prefix) {
      if (authoredKey(entry, work, item, depth + 1) === undefined) return undefined;
    }
    parts.push("]");
    return false;
  }

  if (atom.kind === "recursive") return undefined;

  if (atom.definitions !== undefined && work.mode !== "unique") {
    fail("unsupported", "list.Contains cannot compare values with nested CUE definitions", present(atom.sources[0]));
  }

  const names: string[] = [];
  let final = atom.closed;
  for (const [label, field] of atom.fields) {
    if (!work.charge(1 + label.length, depth)) return undefined;

    if (field.references !== undefined) return undefined;

    if (field.presence !== "optional") names.push(label);

    final &&= field.presence === "regular" || field.value.branches.length === 0;
  }

  parts.push("{");
  for (const key of work.fieldOrder(names, depth)) {
    if (work.exceeded) return undefined;

    const field = present(atom.fields.get(key));
    parts.push(field.presence === "required" ? "!" : "", fieldToken(key));
    if (field.presence === "required") item.concrete = false;

    const child = authoredKey(field.value, work, item, depth + 1);
    if (child === undefined) return undefined;

    final &&= child !== keyStability.provisional;
  }
  parts.push("}");
  return final;
}

function authoredItem(item: Choice, work: KeyWork, depth: number): Key | undefined {
  const key: AuthoredParts = { parts: [], concrete: true };
  const stability = authoredKey(item, work, key, depth);

  if (work.membership && key.problem === "invalid") {
    return { text: "!invalid value", stability: keyStability.provisional, concrete: false };
  }

  return stability === undefined ? undefined : { text: key.parts.join(""), stability, concrete: key.concrete };
}

function checkAuthored(list: List, work: KeyWork, depth: number): Uniqueness {
  return itemUniqueness(
    list.prefix,
    (item) => authoredItem(item, work, depth),
    () => work.exceeded,
  );
}

export function authoredUniqueness(list: List, spend: Spend): Uniqueness {
  return checkAuthored(list, new KeyWork(spend), 0);
}

function dataKey(value: unknown, work: KeyWork, parts: string[], depth: number): boolean {
  if (!work.charge(1, depth)) return false;

  if (typeof value === "string") {
    if (!work.charge(1 + value.length, depth)) return false;

    parts.push(scalarToken("string", value));
  } else if (typeof value === "number") {
    parts.push(scalarToken(Number.isInteger(value) ? "int" : "float", value));
  } else if (typeof value === "boolean") {
    parts.push(scalarToken("bool", value));
  } else if (value === null) {
    parts.push(scalarToken("null", value));
  } else if (Array.isArray(value)) {
    parts.push("[");
    const array: readonly unknown[] = value;
    for (let index = 0; index < array.length; index++) {
      if (!dataKey(array[index], work, parts, depth + 1)) return false;
    }
    parts.push("]");
  } else if (isByteInput(value)) {
    if (!work.charge(1 + value.length, depth)) return false;

    parts.push(scalarToken("bytes", CueBytes.from(value).data));
  } else if (typeof value === "object") {
    const keys: string[] = [];
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;

      if (!work.charge(1 + key.length, depth)) return false;

      keys.push(key);
    }

    parts.push("{");
    for (const key of work.fieldOrder(keys, depth)) {
      if (work.exceeded) return false;

      parts.push(fieldToken(key));
      const field: unknown = Reflect.get(value, key);
      if (!dataKey(field, work, parts, depth + 1)) return false;
    }

    parts.push("}");
  } else {
    return false;
  }

  return true;
}

/** The compiled list plan first verifies each item against the JSON data contract. */
export function dataUniqueness(items: readonly unknown[], spend: Spend): Uniqueness {
  const work = new KeyWork(spend);

  return itemUniqueness(
    items,
    (item) => {
      const parts: string[] = [];

      return dataKey(item, work, parts, 0)
        ? { text: parts.join(""), stability: keyStability.fixedScalar, concrete: true }
        : undefined;
    },
    () => work.exceeded,
  );
}

export interface ListNeedle {
  readonly text: string | undefined;
  readonly invalid?: true;
  readonly concrete: boolean;
  readonly atom: Atom;
}

export function listMembershipConstraint(
  atom: Atom,
  span: Span,
  spend: Spend,
): List & { readonly contains: readonly [ListNeedle] } {
  return { ...listLengthConstraint([span]), contains: [listNeedle(atom, span, spend)] };
}

export function listNeedle(atom: Atom, span: Span, spend: Spend): ListNeedle {
  // The builtin requires a concrete scalar, but accepts a shaped list or struct.
  if (atom.kind === "scalar" && !("literal" in atom)) return { atom, text: undefined, concrete: false };

  const work = new KeyWork(spend, "needle");
  const key: AuthoredParts = { parts: [], concrete: true };
  const stability = authoredKey({ branches: [atom], sources: atom.sources }, work, key, 0);
  if (work.exceeded) fail("limit", "CUE membership work limit exceeded", span);

  if (key.problem === "invalid") return { atom, text: undefined, invalid: true, concrete: false };

  if (key.problem === "incomplete") return { atom, text: undefined, concrete: false };

  if (stability === undefined) {
    fail("unsupported", "Cannot establish CUE equality for this list.Contains argument", span);
  }

  return { atom, text: key.parts.join(""), concrete: key.concrete };
}

type Membership = "match" | "missing" | "incomplete" | "unknown" | "limit";

function matchItems<T>(
  items: readonly T[],
  needles: readonly ListNeedle[],
  work: KeyWork,
  read: (item: T) => Key | undefined,
): Membership {
  const remaining = new Set<string>();
  let unresolvedNeedle = false;
  for (const needle of needles) {
    if (needle.invalid) return "missing";

    if (needle.text === undefined) {
      unresolvedNeedle = true;
      continue;
    }

    if (!work.charge(1 + Math.ceil(needle.text.length / 32), 0)) return "limit";

    remaining.add(needle.text);
  }

  const matched = unresolvedNeedle ? "incomplete" : "match";
  if (remaining.size === 0) return matched;

  let uncertain = false;
  for (let index = 0; index < items.length; index++) {
    const key = read(present(items[index]));
    if (work.exceeded) return "limit";

    if (key) {
      remaining.delete(key.text);
      if (remaining.size === 0) return matched;
    } else {
      uncertain = true;
    }
  }

  return uncertain ? "unknown" : "missing";
}

export function authoredMembership(list: List, needles: readonly ListNeedle[], spend: Spend): Membership {
  const work = new KeyWork(spend, "membership");

  return matchItems(list.prefix, needles, work, (item) => authoredItem(item, work, 0));
}

export function dataMembership(items: readonly unknown[], needles: readonly ListNeedle[], spend: Spend): Membership {
  if (needles.some((needle) => !needle.concrete)) return "missing";

  const work = new KeyWork(spend);

  return matchItems(items, needles, work, (item) => {
    const parts: string[] = [];

    return dataKey(item, work, parts, 0)
      ? { text: parts.join(""), stability: keyStability.fixedScalar, concrete: true }
      : undefined;
  });
}

export function needleIdentity(needle: ListNeedle): string {
  if (needle.invalid) return "!invalid needle";

  return needle.text ?? "!incomplete needle";
}

export function sameListNeedles(
  a: readonly ListNeedle[] | undefined,
  b: readonly ListNeedle[] | undefined,
  spend: (units: number) => void,
): boolean {
  if (a === b) return true;

  if (!a || !b || a.length !== b.length) return false;

  const keys = new Set<string>();
  for (const needle of a) {
    spend(1 + Math.ceil((needle.text?.length ?? 0) / 32));
    keys.add(needleIdentity(needle));
  }

  return b.every((needle) => {
    spend(1 + Math.ceil((needle.text?.length ?? 0) / 32));
    return keys.has(needleIdentity(needle));
  });
}
