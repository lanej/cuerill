import { CueError, limits, present } from "./ast.js";
import type { ErrorCode, Path, Span } from "./ast.js";
import { builtinLength, builtinOperand, fixedLength } from "./builtins.js";
import { Budget, meet, viable } from "./value.js";
import type { Atom, Choice, FieldValue, Struct } from "./value.js";

function reject(code: ErrorCode, message: string, path: Path, sources: readonly Span[]): never {
  throw new CueError({ code, message, path, sources });
}

class DeferredFields {
  private readonly budget = new Budget();
  private readonly cache = new WeakMap<Choice, Choice>();
  private readonly viability = new WeakMap<Atom, boolean>();

  constructor(private readonly requireConcrete: boolean) {}

  resolve(value: Choice, path: Path, depth = 0): Choice {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      return reject("limit", "CUE deferred reference nesting limit exceeded", path, value.sources);
    }

    const cached = this.cache.get(value);
    if (cached) {
      return cached;
    }

    if (
      this.requireConcrete &&
      value.branches.length > 0 &&
      !value.branches.some((branch) => viable(branch, this.budget, depth, this.viability))
    ) {
      const bottom: Choice = { branches: [], sources: value.sources };
      this.cache.set(value, bottom);
      return bottom;
    }

    const branches = value.branches.map((atom) => this.atom(atom, path, depth));
    let result = value;
    if (branches.some((atom, i) => atom !== value.branches[i])) {
      if (branches.length > 1) {
        return reject(
          "unsupported",
          "Deferred references inside unresolved structural alternatives are unsupported",
          path,
          value.sources,
        );
      }

      result = {
        ...value,
        branches,
        ...(value.defaults?.length === 1 ? { defaults: branches } : {}),
        ...(value.pendingListDefaults?.length === 1 ? { pendingListDefaults: branches } : {}),
      };
    }

    this.cache.set(value, result);
    return result;
  }

  private atom(atom: Atom, path: Path, depth: number): Atom {
    switch (atom.kind) {
      case "scalar":
        return atom;
      case "struct":
        return this.struct(atom, path, depth);
      case "list": {
        const prefix = atom.prefix.map((item, index) => this.resolve(item, [...path, index], depth + 1));
        const rest =
          this.requireConcrete && atom.rest ? this.resolve(atom.rest, [...path, prefix.length], depth + 1) : atom.rest;

        return prefix.some((item, index) => item !== atom.prefix[index]) || rest !== atom.rest
          ? { ...atom, prefix, rest }
          : atom;
      }
    }
  }

  private struct(atom: Struct, path: Path, depth: number): Struct {
    const resolved = new Map<string, FieldValue>();
    const active = new Set<string>();
    const resolveField = (name: string, field: FieldValue): FieldValue => {
      const cached = resolved.get(name);
      if (cached) {
        return cached;
      }

      const at = [...path, name];
      const sources = field.value.sources;
      const reference = field.references?.[0];
      if (active.has(name)) {
        return reject("cycle", "Cyclic CUE sibling reference", at, sources);
      }

      if (active.size + depth + 1 > limits.depth) {
        return reject("limit", "CUE sibling reference depth limit exceeded", at, sources);
      }

      active.add(name);
      let value = this.resolve(field.value, at, depth + active.size);
      if (reference) {
        this.budget.consume(reference.span, field.references.length);
        const sameSource =
          field.references.length === 1 ||
          (reference.operation === "length" &&
            field.references.every(
              (other) => other.name === reference.name && other.operation === reference.operation,
            ));
        if (!sameSource || value.branches.length > 1) {
          return reject(
            "unsupported",
            "Deferred sibling references require a single source and no destination disjunction",
            at,
            [reference.span],
          );
        }

        const target = atom.fields.get(reference.name);
        if (
          target === undefined ||
          (target.presence !== "regular" &&
            !(this.requireConcrete && reference.operation === "length" && target.presence === "required"))
        ) {
          return reject("incomplete", `CUE sibling field ${reference.name} has no supplied value`, at, [
            reference.span,
          ]);
        }

        const binding = resolveField(reference.name, target).value;
        const span = reference.span;
        if (reference.operation === "length") {
          const source = builtinOperand(binding, this.budget, span);
          if (
            this.requireConcrete &&
            binding.branches.length > 0 &&
            (binding.branches.length !== 1 || !fixedLength(source, span, this.budget))
          ) {
            return reject(
              "unsupported",
              "A deferred CUE length needs a fixed size for compilation or type generation",
              at,
              [span],
            );
          }

          value = meet(builtinLength(source, span, this.budget), value, this.budget, depth);
        } else {
          if (binding.branches.some((branch) => branch.kind !== "scalar")) {
            return reject("unsupported", "Deferred sibling references require a scalar source", at, [span]);
          }

          const source = binding.branches[0];
          if (this.requireConcrete && source && (binding.branches.length !== 1 || !("literal" in source))) {
            return reject(
              "unsupported",
              "Deferred sibling references need a concrete source for compilation or type generation",
              at,
              [span],
            );
          }

          value = meet(binding, value, this.budget, depth);
        }
      }

      active.delete(name);
      const result = reference || value !== field.value ? { presence: field.presence, value } : field;
      resolved.set(name, result);
      return result;
    };

    const fields = new Map<string, FieldValue>();
    let changed = false;
    for (const [name, field] of atom.fields) {
      const result = this.requireConcrete || field.presence === "regular" ? resolveField(name, field) : field;
      fields.set(name, result);
      changed ||= result !== field;
    }
    const pattern = this.requireConcrete && atom.pattern ? this.resolve(atom.pattern, path, depth + 1) : atom.pattern;

    const labelRules = this.requireConcrete
      ? atom.labelRules?.map((rule) => {
          const value = this.resolve(rule.value, path, depth + 1);

          return value === rule.value ? rule : { ...rule, value };
        })
      : atom.labelRules;
    changed ||= labelRules?.some((rule, index) => rule !== atom.labelRules?.[index]) ?? false;

    return changed || pattern !== atom.pattern
      ? { ...atom, fields, pattern, ...(labelRules ? { labelRules } : {}) }
      : atom;
  }
}

export function resolveDeferred(value: Choice, requireConcrete = false): Choice {
  return new DeferredFields(requireConcrete).resolve(value, []);
}
