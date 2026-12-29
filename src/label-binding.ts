import { fail, limits, present } from "./ast.js";
import { choice, meet } from "./value.js";
import type { Atom, Budget, Choice } from "./value.js";

export function checkLabelBinding(value: Choice, bindings: ReadonlySet<symbol>, budget: Budget): void {
  substituteLabel(value, bindings, undefined, budget, 0);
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
): Choice {
  const span = present(value.sources[0]);
  budget.consume(span, 1 + value.branches.length);
  if (depth > limits.depth) fail("limit", "CUE label binding nesting limit exceeded", span);

  const child = (nested: Choice): Choice => substituteLabel(nested, bindings, key, budget, depth + 1);
  const branches = value.branches.map((atom): Atom | undefined => {
    switch (atom.kind) {
      case "recursive":
        return atom;
      case "scalar": {
        if (atom.labelKeys === undefined) return atom;

        const { labelKeys, ...constraint } = atom;
        budget.consume(span, labelKeys.length);
        const remaining = labelKeys.filter((token) => !bindings.has(token));
        if (remaining.length === labelKeys.length) return atom;

        const base: Atom = { ...constraint, ...(remaining.length === 0 ? {} : { labelKeys: remaining }) };
        if (key === undefined) return base;

        const fixed = choice({ kind: "scalar", type: "string", literal: key, sources: constraint.sources });

        return meet(choice(base), fixed, budget, depth).branches[0];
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
