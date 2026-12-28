import { ExactDecimal } from "./numeric.js";
import type { Scalar, Span } from "./ast.js";
import type { Atom, Budget, Choice, Constraint, Kind } from "./value.js";

type Literal = Constraint & { readonly literal: Scalar };

interface LiteralChoice {
  readonly branches: readonly Literal[];
  readonly defaults: readonly Atom[];
}

export type LiteralDefaultClause = LiteralChoice | { readonly filter: Constraint };

const maxClauses = 7;
const maxLiterals = 128;
const maxStates = 4096;

function isLiteral(atom: Atom): atom is Literal {
  return atom.kind === "scalar" && "literal" in atom;
}

// CUE distinguishes 2 and 2.0 even though they are the same JS number.
class LiteralMap<Value> {
  private readonly kinds = new Map<Kind, Map<Scalar, Value>>();

  get(atom: Literal): Value | undefined {
    return this.kinds.get(atom.type)?.get(this.key(atom.literal));
  }

  set(atom: Literal, value: Value): void {
    let literals = this.kinds.get(atom.type);
    if (literals === undefined) {
      literals = new Map();
      this.kinds.set(atom.type, literals);
    }

    literals.set(this.key(atom.literal), value);
  }

  private key(literal: Scalar): Scalar {
    // Only nonintegral floats use this representation, so their exact text
    // cannot collide with CUE string values in the separate string kind.
    return literal instanceof ExactDecimal ? literal.toString() : literal;
  }
}

export function authoredLiteralChoice(value: Choice): Choice {
  if (value.branches.length > maxLiterals) return value;

  const branches: Literal[] = [];
  const seen = new LiteralMap<true>();
  for (const atom of value.branches) {
    if (!isLiteral(atom) || seen.get(atom)) return value;

    seen.set(atom, true);
    branches.push(atom);
  }

  return { ...value, literalDefaultClauses: [{ branches, defaults: value.defaults ?? [] }] };
}

function clauses(value: Choice): readonly LiteralDefaultClause[] | undefined {
  if (value.literalDefaultClauses) return value.literalDefaultClauses;

  const filter = value.branches[0];
  if (
    value.branches.length === 1 &&
    filter?.kind === "scalar" &&
    !value.foldMayDefer &&
    !value.defaults &&
    !value.unresolvedDefaults &&
    !value.unresolvedListDefaults
  ) {
    return [{ filter }];
  }

  return undefined;
}

export function joinLiteralDefaultClauses(a: Choice, b: Choice): readonly LiteralDefaultClause[] | undefined {
  if (!a.literalDefaultClauses && !b.literalDefaultClauses) return undefined;

  const left = clauses(a);
  const right = clauses(b);
  if (!left || !right || left.length + right.length > maxClauses) return undefined;

  return [...left, ...right];
}

interface Preferences {
  readonly alive: bigint;
  readonly preferred: bigint;
  readonly blocked: bigint;
  readonly lastMarked: bigint;
}

interface LiteralEvent {
  readonly allowed: bigint;
  readonly marked?: bigint;
}

function apply(state: Preferences, event: LiteralEvent): Preferences {
  const alive = state.alive & event.allowed;
  const { preferred, blocked, lastMarked } = state;
  if (event.marked === undefined) {
    return { alive, preferred: preferred & alive, blocked: blocked & alive, lastMarked: lastMarked & alive };
  }

  // A disjunction becomes neutral if none of its preferred branches survive.
  // The most recent marks also keep the left operand's preference mode active.
  const leftActive = ((preferred | lastMarked) & alive) !== 0n;
  const rightMarked = event.marked & alive;
  const nextBlocked = (leftActive ? blocked & alive : 0n) | (rightMarked !== 0n ? alive & ~rightMarked : 0n);

  return {
    alive,
    preferred: ((leftActive ? preferred & alive : 0n) | rightMarked) & ~nextBlocked,
    blocked: nextBlocked,
    lastMarked: rightMarked,
  };
}

export function resolveLiteralDefaults(
  clauses: readonly LiteralDefaultClause[],
  branches: readonly Atom[],
  accepts: (literal: Constraint, filter: Constraint) => boolean,
  budget: Budget,
  span: Span,
): readonly Atom[] | undefined {
  const literals: { bit: bigint; atom: Literal }[] = [];
  const bitsByLiteral = new LiteralMap<bigint>();
  for (const clause of clauses) {
    if ("filter" in clause) continue;

    for (const atom of clause.branches) {
      if (bitsByLiteral.get(atom) !== undefined) continue;

      if (literals.length === maxLiterals) return undefined;

      const bit = 1n << BigInt(literals.length);
      bitsByLiteral.set(atom, bit);
      literals.push({ bit, atom });
    }
  }

  const bitFor = (atom: Atom) => (isLiteral(atom) ? bitsByLiteral.get(atom) : undefined) ?? 0n;
  const mask = (atoms: readonly Atom[]) => atoms.reduce((bits, atom) => bits | bitFor(atom), 0n);
  const universe = (1n << BigInt(literals.length)) - 1n;
  const events: LiteralEvent[] = [];
  const filters: Constraint[] = [];
  for (const clause of clauses) {
    if ("filter" in clause) {
      filters.push(clause.filter);
    } else {
      events.push({ allowed: mask(clause.branches), marked: mask(clause.defaults) });
    }
  }

  // Consider each excluded literal separately so the result also covers
  // filters applied together or distributed across different branches.
  for (const { bit, atom } of literals) {
    if (filters.some((filter) => !accepts(atom, filter))) {
      events.push({ allowed: universe & ~bit });
      if (events.length > maxClauses) return undefined;
    }
  }

  const finalAlive = mask(branches);
  if (branches.some((atom) => bitFor(atom) === 0n)) return undefined;

  const seen = new Set<string>();
  let preferred: bigint | undefined;
  const visit = (state: Preferences, remaining: number): boolean => {
    budget.consume(span);
    if (remaining === 0) {
      preferred ??= state.preferred;
      return state.alive === finalAlive && state.preferred === preferred;
    }

    const key = [remaining, state.alive, state.preferred, state.blocked, state.lastMarked].join(",");
    if (seen.has(key)) return true;

    if (seen.size === maxStates) return false;

    seen.add(key);

    return events.every((event, index) => {
      const bit = 1 << index;
      return (remaining & bit) === 0 || visit(apply(state, event), remaining ^ bit);
    });
  };

  if (!visit({ alive: universe, preferred: 0n, blocked: 0n, lastMarked: 0n }, (1 << events.length) - 1)) {
    return undefined;
  }

  const selected = preferred ?? 0n;
  return branches.filter((atom) => (bitFor(atom) & selected) !== 0n);
}
