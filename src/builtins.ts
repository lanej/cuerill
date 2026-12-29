import { CueBytes } from "./bytes.js";
import { isNumeric } from "./numeric.js";
import { present } from "./ast.js";
import type { Span } from "./ast.js";
import { sameAlternative } from "./equivalence.js";
import { choice, joinSources, presentOperandBranches, requireResolvedConditionalFields } from "./value.js";
import type { Atom, Budget, Choice } from "./value.js";

export function builtinOperand(
  value: Choice,
  budget: Budget,
  span: Span,
  preserveNumericSpelling = false,
): Atom | undefined {
  const candidates = presentOperandBranches(value, (units) => {
    budget.consume(span, units);
  });
  const first = candidates[0];
  if (first?.kind === "struct") requireResolvedConditionalFields(first, span);

  if (!first || !candidates.every((candidate) => sameAlternative(first, candidate, budget, span, "constraints"))) {
    return undefined;
  }

  if (
    preserveNumericSpelling &&
    first.kind === "scalar" &&
    isNumeric(first.literal) &&
    candidates.some((candidate) => candidate.kind === "scalar" && candidate.numberText !== first.numberText)
  ) {
    return { ...first, numberText: null };
  }

  return first;
}

export function utf8Length(text: string, budget: Budget, span: Span): number {
  budget.consume(span, 1 + text.length);
  return utf8ByteCount(text);
}

export function utf8ByteCount(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const point = present(character.codePointAt(0));
    if (point <= 0x7f) {
      bytes++;
    } else if (point <= 0x7ff) {
      bytes += 2;
    } else if (point <= 0xffff) {
      bytes += 3;
    } else {
      bytes += 4;
    }
  }
  return bytes;
}

export function builtinLength(atom: Atom | undefined, span: Span, budget: Budget): Choice {
  budget.consume(span);
  const sources = joinSources([span], atom?.sources ?? []);
  let literal: number;
  if (atom?.kind === "list" && atom.lengthBounds?.withoutShape !== true) {
    literal = atom.prefix.length;
  } else if (atom?.kind === "struct") {
    requireResolvedConditionalFields(atom, span);
    literal = 0;
    for (const field of atom.fields.values()) {
      budget.consume(span);
      if (field.presence === "regular") {
        literal++;
      }
    }
  } else if (atom?.kind === "scalar" && typeof atom.literal === "string") {
    literal = utf8Length(atom.literal, budget, span);
  } else if (atom?.kind === "scalar" && atom.literal instanceof CueBytes) {
    literal = atom.literal.length;
  } else {
    return { branches: [], sources };
  }

  return choice({ kind: "scalar", type: "int", literal, sources });
}

export function fixedLength(atom: Atom | undefined, span: Span, budget: Budget): boolean {
  if (atom?.kind === "list") {
    return atom.rest === undefined && atom.lengthBounds?.withoutShape !== true;
  }

  if (atom?.kind === "struct") {
    if (
      !atom.closed ||
      atom.pattern !== undefined ||
      atom.labelRules !== undefined ||
      atom.conditionalGuards !== undefined ||
      atom.deferredConditionalFields === true
    ) {
      return false;
    }

    for (const field of atom.fields.values()) {
      budget.consume(span);
      if (field.presence !== "regular") {
        return false;
      }
    }

    return true;
  }

  // A concrete scalar is immutable even if len() ultimately rejects its kind.
  return atom?.kind === "scalar" && "literal" in atom && atom.labelTerms === undefined;
}

const elementKinds = ["int", "float", "string", "bool", "null", "struct", "list"] as const;

export function incompatibleElementKinds(values: readonly Choice[], span: Span, budget: Budget): boolean {
  for (const value of values) {
    budget.consume(span, 1 + value.branches.length * elementKinds.length);
    if (value.branches.length === 0) {
      return false;
    }
  }

  return !elementKinds.some((kind) =>
    values.every((value) =>
      value.branches.some((atom) => {
        if (atom.kind !== "scalar") {
          return atom.kind === kind;
        }

        return (
          atom.type === "any" || atom.type === kind || (atom.type === "number" && (kind === "int" || kind === "float"))
        );
      }),
    ),
  );
}
