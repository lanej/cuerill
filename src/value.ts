import { CueError, fail, limits, present } from "./ast.js";
import type { Bound, Presence, Scalar, Span } from "./ast.js";
import type { RegexConstraint } from "./regex.js";

interface Located {
  readonly sources: readonly Span[];
}
export type Kind = "string" | "number" | "int" | "float" | "bool" | "null" | "any";

export interface Choice extends Located {
  readonly branches: readonly Atom[];
  readonly defaults?: readonly Atom[];
  readonly lastMarked?: readonly Atom[];
  readonly nestedDefaults?: true;
  readonly unresolvedDefaults?: true;
}

export interface Constraint extends Located {
  readonly kind: "scalar";
  readonly type: Kind;
  readonly literal?: Scalar;
  readonly lower?: Limit;
  readonly upper?: Limit;
  readonly regex?: readonly RegexConstraint[];
}

export interface Limit {
  readonly value: number;
  readonly inclusive: boolean;
}

export interface SiblingReference {
  readonly name: string;
  readonly span: Span;
}

export interface FieldValue {
  readonly presence: Presence;
  readonly value: Choice;
  readonly references?: readonly SiblingReference[];
}

export interface Struct extends Located {
  readonly kind: "struct";
  readonly fields: ReadonlyMap<string, FieldValue>;
  readonly pattern: Choice | undefined;
  readonly closed: boolean;
}

export interface List extends Located {
  readonly kind: "list";
  readonly prefix: readonly Choice[];
  readonly rest: Choice | undefined;
}

export type Atom = Constraint | Struct | List;

export class Budget {
  remaining: number = limits.work;

  consume(span: Span): void {
    if (--this.remaining < 0) {
      fail("limit", "CUE semantic work limit exceeded", span);
    }
  }
}

export function choice(atom: Atom): Choice {
  return { branches: [atom], sources: atom.sources };
}

export function conflict(value: Choice): never {
  throw new CueError({ code: "conflict", message: "Incompatible CUE constraints", path: [], sources: value.sources });
}

export function isNumber(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))
  );
}

export function acceptsScalar(value: unknown, scalar: Constraint, authoredFloat = false): boolean {
  switch (scalar.type) {
    case "string":
      if (typeof value !== "string") {
        return false;
      }

      break;
    case "bool":
      if (typeof value !== "boolean") {
        return false;
      }

      break;
    case "null":
      if (value !== null) {
        return false;
      }

      break;
    case "number":
      if (!isNumber(value)) {
        return false;
      }

      break;
    case "float":
      // A decoded JS integer has lost any source float spelling. For external
      // data use the type JSON.stringify would emit; authored literals retain
      // their CUE float kind even when their numeric value is integral.
      if (!isNumber(value) || (!authoredFloat && Number.isInteger(value))) {
        return false;
      }

      break;
    case "int":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        return false;
      }

      break;
    case "any":
      break;
  }
  if ("literal" in scalar && scalar.literal !== value) {
    return false;
  }

  if (typeof value === "number") {
    if (scalar.lower && (value < scalar.lower.value || (value === scalar.lower.value && !scalar.lower.inclusive))) {
      return false;
    }

    if (scalar.upper && (value > scalar.upper.value || (value === scalar.upper.value && !scalar.upper.inclusive))) {
      return false;
    }
  }

  return !scalar.regex || (typeof value === "string" && scalar.regex.every((regex) => regex.expression.test(value)));
}

export function bound(op: Bound, value: number, span: Span): Constraint {
  const limit = { value, inclusive: op.length === 2 };

  return {
    kind: "scalar",
    type: "number",
    sources: [span],
    ...(op.startsWith("<") ? { upper: limit } : { lower: limit }),
  };
}

function moreRestrictive(first: Limit | undefined, second: Limit | undefined, higher: boolean): Limit | undefined {
  if (!first || !second) {
    return first ?? second;
  }

  if (first.value === second.value) {
    return first.inclusive ? second : first;
  }

  return first.value > second.value === higher ? first : second;
}

function literalOf(a: Constraint, b: Constraint): { readonly literal?: Scalar } {
  if ("literal" in a) {
    return { literal: a.literal };
  }

  if ("literal" in b) {
    return { literal: b.literal };
  }

  return {};
}

function scalarMeet(a: Constraint, b: Constraint, sources: readonly Span[]): Constraint | undefined {
  let type: Kind;
  if (a.type === b.type || b.type === "any") {
    type = a.type;
  } else if (a.type === "any") {
    type = b.type;
  } else if (a.type === "number" && (b.type === "int" || b.type === "float")) {
    type = b.type;
  } else if (b.type === "number" && (a.type === "int" || a.type === "float")) {
    type = a.type;
  } else {
    return undefined;
  }

  if ("literal" in a && "literal" in b && a.literal !== b.literal) {
    return undefined;
  }

  const lower = moreRestrictive(a.lower, b.lower, true);
  const upper = moreRestrictive(a.upper, b.upper, false);
  if (lower && upper) {
    const min = type === "int" ? (lower.inclusive ? Math.ceil(lower.value) : Math.floor(lower.value) + 1) : lower.value;
    const max = type === "int" ? (upper.inclusive ? Math.floor(upper.value) : Math.ceil(upper.value) - 1) : upper.value;
    if (min > max || (type !== "int" && min === max && (!lower.inclusive || !upper.inclusive))) {
      return undefined;
    }
  }

  const regex = a.regex && b.regex ? [...new Set([...a.regex, ...b.regex])] : (a.regex ?? b.regex);
  const result: Constraint = {
    kind: "scalar",
    type,
    sources,
    ...literalOf(a, b),
    ...(lower ? { lower } : {}),
    ...(upper ? { upper } : {}),
    ...(regex ? { regex } : {}),
  };
  if ("literal" in result && !acceptsScalar(result.literal, result, result.type === "float")) {
    return undefined;
  }

  return result;
}

export function withPresence(a: Presence, b: Presence): Presence {
  if (a === "regular" || b === "regular") {
    return "regular";
  }

  if (a === "required" || b === "required") {
    return "required";
  }

  return "optional";
}

function structMeet(a: Struct, b: Struct, sources: readonly Span[], budget: Budget, depth: number): Struct | undefined {
  const fields = new Map<string, FieldValue>();
  for (const key of new Set([...a.fields.keys(), ...b.fields.keys()])) {
    const left = a.fields.get(key);
    const right = b.fields.get(key);
    const field = left ?? right;
    if (!field) {
      continue;
    }

    const presence = left && right ? withPresence(left.presence, right.presence) : field.presence;
    const va = left?.value ?? a.pattern;
    const vb = right?.value ?? b.pattern;
    if ((!va && a.closed) || (!vb && b.closed)) {
      if (presence === "regular") {
        return undefined;
      }

      fields.set(key, { presence, value: { branches: [], sources: field.value.sources } });
      continue;
    }

    const value = va && vb ? meet(va, vb, budget, depth + 1) : field.value;
    if (value.branches.length === 0 && presence === "regular") {
      return undefined;
    }

    const references =
      left?.references && right?.references
        ? [...left.references, ...right.references]
        : (left?.references ?? right?.references);
    fields.set(key, { presence, value, ...(references ? { references } : {}) });
  }
  let pattern: Choice | undefined;
  if (a.pattern && b.pattern) {
    pattern = meet(a.pattern, b.pattern, budget, depth + 1);
  } else if (!a.closed && !b.closed) {
    pattern = a.pattern ?? b.pattern;
  } else if (a.closed && !b.closed) {
    pattern = a.pattern;
  } else if (b.closed && !a.closed) {
    pattern = b.pattern;
  }

  return { kind: "struct", fields, pattern, closed: a.closed || b.closed, sources };
}

function listMeet(a: List, b: List, sources: readonly Span[], budget: Budget, depth: number): List | undefined {
  const length = Math.max(a.prefix.length, b.prefix.length);
  if ((!a.rest && a.prefix.length !== length) || (!b.rest && b.prefix.length !== length)) {
    return undefined;
  }

  const prefix: Choice[] = [];
  for (let index = 0; index < length; index++) {
    const left = a.prefix[index] ?? a.rest;
    const right = b.prefix[index] ?? b.rest;
    if (!left || !right) {
      return undefined;
    }

    const item = meet(left, right, budget, depth + 1);
    if (item.branches.length === 0) {
      return undefined;
    }

    prefix.push(item);
  }
  const rest = a.rest && b.rest ? meet(a.rest, b.rest, budget, depth + 1) : undefined;
  return { kind: "list", prefix, rest, sources };
}

function joinSources(a: readonly Span[], b: readonly Span[]): readonly Span[] {
  return [...new Set([...a, ...b])].slice(0, 16);
}

function meetAtom(a: Atom, b: Atom, budget: Budget, depth: number): Atom | undefined {
  if (a === b) {
    return a;
  }

  if (a.kind === "scalar" && a.type === "any") {
    return b;
  }

  if (b.kind === "scalar" && b.type === "any") {
    return a;
  }

  const sources = joinSources(a.sources, b.sources);
  if (a.kind === "scalar" && b.kind === "scalar") {
    return scalarMeet(a, b, sources);
  }

  if (a.kind === "struct" && b.kind === "struct") {
    return structMeet(a, b, sources, budget, depth);
  }

  if (a.kind === "list" && b.kind === "list") {
    return listMeet(a, b, sources, budget, depth);
  }

  return undefined;
}

export function viable(atom: Atom, budget: Budget, depth = 0): boolean {
  const span = present(atom.sources[0]);
  budget.consume(span);
  if (depth > limits.depth) {
    fail("limit", "CUE value nesting limit exceeded", span);
  }

  if (atom.kind === "struct") {
    for (const field of atom.fields.values()) {
      if (field.presence !== "optional" && !field.value.branches.some((branch) => viable(branch, budget, depth + 1))) {
        return false;
      }
    }
  }

  if (atom.kind === "list") {
    return atom.prefix.every((item) => item.branches.some((branch) => viable(branch, budget, depth + 1)));
  }

  return true;
}

export function meet(a: Choice, b: Choice, budget: Budget, depth = 0): Choice {
  if (a === b) {
    return a;
  }

  const sources = joinSources(a.sources, b.sources);
  const branches: Atom[] = [];
  const span = present(sources[0]);
  if (depth > limits.depth) {
    fail("limit", "CUE unification nesting limit exceeded", span);
  }

  if (a.branches.length * b.branches.length > limits.alternatives) {
    fail("limit", "CUE disjunction product exceeds the alternative limit", span);
  }

  const hasAlternatives = a.branches.length > 1 || b.branches.length > 1;
  const preferences: { result: Atom; left: boolean; right: boolean }[] = [];
  let leftSurvives = false;
  let rightSurvives = false;
  for (const left of a.branches) {
    for (const right of b.branches) {
      budget.consume(span);
      const result = meetAtom(left, right, budget, depth);
      if (!result || (hasAlternatives && !viable(result, budget, depth))) {
        continue;
      }

      if (a.defaults || b.defaults) {
        // Keep each product separate when multiple pairs produce the same atom.
        const branch = { ...result };
        const leftPreferred = a.defaults?.includes(left) ?? false;
        const rightPreferred = b.defaults?.includes(right) ?? false;
        leftSurvives ||= leftPreferred || (a.lastMarked?.includes(left) ?? false);
        rightSurvives ||= rightPreferred;
        preferences.push({ result: branch, left: leftPreferred, right: rightPreferred });
        branches.push(branch);
      } else {
        branches.push(result);
      }
    }
  }

  const unresolved =
    a.unresolvedDefaults === true ||
    b.unresolvedDefaults === true ||
    (a.branches.length > 1 && b.nestedDefaults === true);
  const combined: Choice = { sources, branches, ...(unresolved ? { unresolvedDefaults: true } : {}) };

  // The most recent disjunction can keep a marked branch alive even when the
  // accumulated conjunction has no default for that branch.
  if (!leftSurvives && !rightSurvives) {
    return combined;
  }

  const defaults = preferences
    .filter(({ left, right }) => (!leftSurvives || left) && (!rightSurvives || right))
    .map(({ result }) => result);
  const lastMarked = preferences.filter(({ right }) => right).map(({ result }) => result);
  return { ...combined, defaults, lastMarked };
}
