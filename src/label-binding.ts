import { fail, limits, present } from "./ast.js";
import { renderInterpolation } from "./interpolation.js";
import { choice, meet } from "./value.js";
import type { Atom, Budget, Choice } from "./value.js";

export type LabelPart = string | symbol;
export type LabelTerm = symbol | readonly LabelPart[];

export const nonCanonicalLabel = "A computed CUE label binding needs an NFC-normalized key";

export function sameLabelTerm(left: LabelTerm, right: LabelTerm, spend: (units: number) => void): boolean {
  if (left === right) return true;

  if (typeof left === "symbol" || typeof right === "symbol" || left.length !== right.length) return false;

  return left.every((part, index) => {
    const other = right[index];
    const compared = typeof part === "string" && typeof other === "string" ? Math.min(part.length, other.length) : 0;
    spend(1 + Math.ceil(compared / 32));

    return part === other;
  });
}

export function checkLabelBinding(value: Choice, bindings: ReadonlySet<symbol>, budget: Budget): boolean {
  const inspection = { computed: false };
  substituteLabel(value, bindings, undefined, budget, 0, inspection);

  return inspection.computed;
}

export function bindLabel(
  value: Choice,
  bindings: ReadonlySet<symbol>,
  key: string,
  budget: Budget,
  depth: number,
): Choice {
  return substituteLabel(value, bindings, key, budget, depth);
}

function substituteLabel(
  value: Choice,
  bindings: ReadonlySet<symbol>,
  key: string | undefined,
  budget: Budget,
  depth: number,
  inspection?: { computed: boolean },
): Choice {
  const span = present(value.sources[0]);
  budget.consume(span, 1 + value.branches.length);
  if (depth > limits.depth) fail("limit", "CUE label binding nesting limit exceeded", span);

  const child = (nested: Choice): Choice => substituteLabel(nested, bindings, key, budget, depth + 1, inspection);
  const branches = value.branches.map((atom): Atom | undefined => {
    switch (atom.kind) {
      case "recursive":
        return atom;
      case "scalar": {
        if (atom.labelTerms === undefined) return atom;

        const { labelTerms, ...constraint } = atom;
        const remaining: LabelTerm[] = [];
        const literals: string[] = [];
        let changed = false;
        for (const term of labelTerms) {
          budget.consume(span);
          if (typeof term === "symbol") {
            if (!bindings.has(term)) remaining.push(term);
            else {
              changed = true;
              if (key !== undefined) literals.push(key);
            }

            continue;
          }

          let replaced = false;
          const parts: LabelPart[] = [];
          for (const part of term) {
            budget.consume(span);
            if (typeof part === "symbol" && bindings.has(part)) {
              replaced = true;
              if (inspection !== undefined) inspection.computed = true;

              if (key !== undefined) parts.push(key);
            } else {
              parts.push(part);
            }
          }

          changed ||= replaced;
          if (!replaced) remaining.push(term);
          else if (parts.some((part) => typeof part === "symbol")) remaining.push(parts);
          else if (key !== undefined) {
            const literal = renderInterpolation(
              parts,
              (part) => (typeof part === "string" ? part : undefined),
              span,
              budget,
            );
            literals.push(present(literal));
          }
        }

        if (!changed) return atom;

        let result = choice({ ...constraint, ...(remaining.length === 0 ? {} : { labelTerms: remaining }) });
        for (const literal of literals) {
          const fixed = choice({ kind: "scalar", type: "string", literal, sources: constraint.sources });
          result = meet(result, fixed, budget, depth);
        }

        return result.branches[0];
      }
      case "list": {
        const prefix = atom.prefix.map(child);
        const rest = atom.rest && child(atom.rest);

        return rest === atom.rest && prefix.every((item, index) => item === atom.prefix[index])
          ? atom
          : { ...atom, prefix, rest };
      }
      case "struct": {
        const fields = new Map(atom.fields);
        let changed = false;
        for (const [name, field] of atom.fields) {
          const resolved = child(field.value);
          if (resolved !== field.value) {
            changed = true;
            fields.set(name, { ...field, value: resolved });
          }
        }

        const pattern = atom.pattern && child(atom.pattern);
        const labelRules = atom.labelRules?.map((rule) => {
          const resolved = child(rule.value);
          changed ||= resolved !== rule.value;
          return resolved === rule.value ? rule : { ...rule, value: resolved };
        });

        return changed || pattern !== atom.pattern
          ? { ...atom, fields, pattern, ...(labelRules === undefined ? {} : { labelRules }) }
          : atom;
      }
    }
  });

  if (branches.every((atom, index) => atom === value.branches[index])) return value;

  if (branches.length !== 1 || value.pendingListDefaults !== undefined || value.disjunctiveConjuncts !== undefined) {
    fail("unsupported", "A CUE label binding inside composed alternatives needs deferred evaluation", span);
  }

  const resolved = branches[0];
  if (resolved === undefined) return { branches: [], sources: value.sources };

  const original = present(value.branches[0]);
  const replace = (atom: Atom) => (atom === original ? resolved : atom);

  return {
    ...value,
    branches: [resolved],
    ...(value.defaults === undefined ? {} : { defaults: value.defaults.map(replace) }),
    ...(value.lastMarked === undefined ? {} : { lastMarked: value.lastMarked.map(replace) }),
  };
}
