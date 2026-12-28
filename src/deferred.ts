import { CueError, limits, present } from "./ast.js";
import type { ErrorCode, Path, Span } from "./ast.js";
import { stringOrderWork } from "./ordering.js";
import { builtinLength, builtinOperand, fixedLength } from "./builtins.js";
import {
  bound,
  Budget,
  choice,
  isBoundReference,
  meet,
  presentOperandBranches,
  sameFieldReference,
  viable,
} from "./value.js";
import type { Atom, BoundReference, Choice, FieldReference, FieldValue, Struct } from "./value.js";

function reject(code: ErrorCode, message: string, path: Path, sources: readonly Span[]): never {
  throw new CueError({ code, message, path, sources });
}

function boundType(atom: Atom): "number" | "string" | undefined {
  if (atom.kind !== "scalar") return undefined;

  if (atom.type === "string") return "string";

  return atom.type === "int" || atom.type === "float" || atom.type === "number" ? "number" : undefined;
}

class Occurrence {
  readonly children = new Map<string | number, Occurrence>();
  readonly frames = new WeakMap<Struct, Map<StructFrame | undefined, StructFrame>>();
}

interface StructFrame {
  readonly occurrence: Occurrence;
  readonly atom: Struct;
  readonly parent: StructFrame | undefined;
  readonly path: Path;
  readonly fields: Map<string, FieldValue>;
  readonly active: Set<string>;
  materialized?: Struct;
}

interface Source {
  readonly value: Choice;
  readonly path: Path;
  readonly parent: StructFrame;
}

class DeferredFields {
  private readonly budget = new Budget();
  private readonly viability = new WeakMap<Atom, boolean>();
  private readonly occurrences = new Occurrence();
  private activeFields = 0;
  private alternativeDepth = 0;

  constructor(private readonly requireConcrete: boolean) {}

  resolve(value: Choice, path: Path, parent?: StructFrame, depth = 0): Choice {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      return reject("limit", "CUE deferred reference nesting limit exceeded", path, value.sources);
    }

    if (
      this.requireConcrete &&
      value.branches.length > 0 &&
      !value.branches.some((branch) => viable(branch, this.budget, depth, this.viability))
    ) {
      return { branches: [], sources: value.sources };
    }

    const alternatives = value.branches.length > 1;
    if (alternatives) this.alternativeDepth++;

    const branches = value.branches.map((atom) => this.atom(atom, path, parent, depth));

    if (alternatives) this.alternativeDepth--;

    if (!branches.some((atom, i) => atom !== value.branches[i])) return value;

    if (branches.length > 1) {
      return reject(
        "unsupported",
        "Deferred references inside unresolved structural alternatives are unsupported",
        path,
        value.sources,
      );
    }

    return {
      ...value,
      branches,
      ...(value.defaults?.length === 1 ? { defaults: branches } : {}),
      ...(value.pendingListDefaults?.length === 1 ? { pendingListDefaults: branches } : {}),
    };
  }

  private atom(atom: Atom, path: Path, parent: StructFrame | undefined, depth: number): Atom {
    switch (atom.kind) {
      case "scalar":
        return atom;
      case "struct":
        return this.materialize(this.frame(atom, path, parent), depth);
      case "list": {
        const prefix = atom.prefix.map((item, index) => this.resolve(item, [...path, index], parent, depth + 1));
        const rest =
          this.requireConcrete && atom.rest
            ? this.resolve(atom.rest, [...path, prefix.length], parent, depth + 1)
            : atom.rest;

        return prefix.some((item, index) => item !== atom.prefix[index]) || rest !== atom.rest
          ? { ...atom, prefix, rest }
          : atom;
      }
    }
  }

  private frame(atom: Struct, path: Path, parent: StructFrame | undefined): StructFrame {
    let occurrence = parent?.occurrence ?? this.occurrences;
    const span = present(atom.sources[0]);
    const start = parent?.path.length ?? 0;
    this.budget.consume(span, 1 + path.length - start);
    for (let index = start; index < path.length; index++) {
      const part = present(path[index]);
      let child = occurrence.children.get(part);
      if (!child) {
        child = new Occurrence();
        occurrence.children.set(part, child);
      }

      occurrence = child;
    }

    let contexts = occurrence.frames.get(atom);
    if (!contexts) {
      contexts = new Map();
      occurrence.frames.set(atom, contexts);
    }

    const existing = contexts.get(parent);
    if (existing) return existing;

    const frame: StructFrame = {
      occurrence,
      atom,
      parent,
      path,
      fields: new Map(),
      active: new Set(),
    };
    contexts.set(parent, frame);
    return frame;
  }

  private materialize(frame: StructFrame, depth: number): Struct {
    if (frame.materialized !== undefined) return frame.materialized;

    const { atom, path } = frame;
    const fields = new Map<string, FieldValue>();
    let changed = false;
    for (const [name, field] of atom.fields) {
      let result = field;
      if (this.requireConcrete || field.presence === "regular") {
        result = this.field(frame, name, field);
        const value = this.resolve(result.value, [...path, name], frame, depth + 1);
        if (value !== result.value) result = { ...result, value };
      }

      fields.set(name, result);
      changed ||= result !== field;
    }

    const pattern =
      this.requireConcrete && atom.pattern ? this.resolve(atom.pattern, path, frame, depth + 1) : atom.pattern;
    const labelRules = this.requireConcrete
      ? atom.labelRules?.map((rule) => {
          const value = this.resolve(rule.value, path, frame, depth + 1);

          return value === rule.value ? rule : { ...rule, value };
        })
      : atom.labelRules;
    changed ||= labelRules?.some((rule, index) => rule !== atom.labelRules?.[index]) ?? false;

    frame.materialized =
      changed || pattern !== atom.pattern ? { ...atom, fields, pattern, ...(labelRules ? { labelRules } : {}) } : atom;
    return frame.materialized;
  }

  // Resolve the selected field itself before traversing children. A source struct
  // can contain an unrelated descendant that reads another field in that struct.
  private field(frame: StructFrame, name: string, field: FieldValue): FieldValue {
    const reference = field.references?.[0];
    if (!reference) return field;

    const cached = frame.fields.get(name);
    if (cached) return cached;

    const path = [...frame.path, name];
    const sources = field.value.sources;
    if (frame.active.has(name)) {
      return reject("cycle", "Cyclic CUE field reference", path, sources);
    }

    if (++this.activeFields + path.length > limits.depth) {
      return reject("limit", "CUE field reference depth limit exceeded", path, sources);
    }

    frame.active.add(name);
    const span = reference.span;
    this.budget.consume(span, field.references.length * (1 + (reference.selectors?.length ?? 0)));
    const result = field.references.some(isBoundReference)
      ? this.bounds(frame, field, field.references, path)
      : this.alias(frame, field, reference, path);
    frame.active.delete(name);
    this.activeFields--;
    frame.fields.set(name, result);
    return result;
  }

  private bounds(frame: StructFrame, field: FieldValue, references: readonly FieldReference[], path: Path): FieldValue {
    if (this.alternativeDepth > 0) {
      return reject(
        "unsupported",
        "Deferred bounds inside unresolved CUE structural alternatives are unsupported",
        path,
        field.value.sources,
      );
    }

    let value = field.value;
    const live: BoundReference[] = [];
    for (const reference of references) {
      if (!isBoundReference(reference)) {
        return reject("unsupported", "Combining a deferred bound with a field alias or length is unsupported", path, [
          reference.span,
        ]);
      }

      const { span, operation } = reference;
      const source = this.source(frame, reference, path).value;
      const candidates = this.requireConcrete
        ? source.branches
        : presentOperandBranches(source, (units) => {
            this.budget.consume(span, units);
          });
      if (candidates.length === 0) {
        return { presence: field.presence, value: { branches: [], sources: source.sources } };
      }

      this.budget.consume(span, candidates.length);
      const first = present(candidates[0]);
      const optionalSource = frame.atom.fields.get(reference.name)?.presence === "optional";
      const literal = first.kind === "scalar" ? first.literal : undefined;
      if (!optionalSource && (typeof literal === "number" || typeof literal === "string")) {
        const concrete = candidates.every((atom) => {
          if (atom.kind !== "scalar" || first.kind !== "scalar" || atom.type !== first.type) return false;

          if (typeof literal === "string" && typeof atom.literal === "string") {
            this.budget.consume(span, stringOrderWork(literal, atom.literal));
          }

          return atom.literal === literal;
        });
        if (concrete) {
          value = meet(value, choice(bound(operation, literal, span)), this.budget, path.length);
          continue;
        }
      }

      const valueType = boundType(first);
      if (valueType === undefined || !candidates.every((atom) => boundType(atom) === valueType)) {
        return reject("unsupported", "A deferred CUE bound requires a uniformly numeric or string source", path, [
          span,
        ]);
      }

      if (!this.requireConcrete) {
        return reject("incomplete", "A deferred CUE bound needs a concrete source", path, [span]);
      }

      const orderable = choice({ kind: "scalar", type: valueType, sources: [span] });
      value = meet(value, orderable, this.budget, path.length);
      live.push({ ...reference, valueType });
    }

    return {
      presence: field.presence,
      value,
      ...(live.length > 0 && value.branches.length > 0 ? { references: live } : {}),
    };
  }

  private alias(frame: StructFrame, field: FieldValue, reference: FieldReference, path: Path): FieldValue {
    const span = reference.span;
    const sameSource = field.references?.every((other) => sameFieldReference(reference, other));
    if (sameSource !== true || field.value.branches.length > 1) {
      return reject(
        "unsupported",
        "Deferred field references require a single source and no destination disjunction",
        path,
        [span],
      );
    }

    const source = this.source(frame, reference, path);
    let constraint = source.value;
    if (reference.operation === "length") {
      const binding = this.resolve(source.value, source.path, source.parent, source.path.length);
      const selected = builtinOperand(binding, this.budget, span);
      if (
        this.requireConcrete &&
        binding.branches.length > 0 &&
        (binding.branches.length !== 1 || !fixedLength(selected, span, this.budget))
      ) {
        return reject(
          "unsupported",
          "A deferred CUE length needs a fixed size for compilation or type generation",
          path,
          [span],
        );
      }

      constraint = builtinLength(selected, span, this.budget);
    } else {
      if (constraint.branches.some((branch) => branch.kind !== "scalar")) {
        return reject("unsupported", "Deferred field references require a scalar source", path, [span]);
      }

      const first = constraint.branches[0];
      if (this.requireConcrete && first && (constraint.branches.length !== 1 || !("literal" in first))) {
        return reject(
          "unsupported",
          "Deferred field references need a concrete source for compilation or type generation",
          path,
          [span],
        );
      }
    }

    const value = meet(constraint, field.value, this.budget, path.length);
    return { presence: field.presence, value };
  }

  private source(frame: StructFrame, reference: FieldReference, destination: Path): Source {
    const { scope, span, name } = reference;
    let owner = frame;
    while (scope !== undefined && owner.atom.lexicalScopes?.has(scope) !== true) {
      this.budget.consume(span);
      const parent = owner.parent;
      if (!parent) {
        return reject(
          "unsupported",
          "The lexical source of a deferred CUE reference is outside the selected value",
          destination,
          [span],
        );
      }

      owner = parent;
    }

    const acceptBoundSource = this.requireConcrete && isBoundReference(reference);
    const acceptRequired = this.requireConcrete && (scope !== undefined || reference.operation === "length");
    const available = (field: FieldValue | undefined): field is FieldValue =>
      field !== undefined &&
      (field.presence === "regular" || acceptBoundSource || (acceptRequired && field.presence === "required"));
    const sourcePath = [...owner.path, name];
    const target = owner.atom.fields.get(name);
    if (!available(target)) {
      return reject("incomplete", `CUE field ${name} has no supplied value`, destination, [span]);
    }

    // A bound can read a supplied literal without resolving the
    // source's own constraints first. The same receiver checks those separately.
    const raw = target.value;
    const first = raw.branches[0];
    let useRaw = false;
    if (isBoundReference(reference)) {
      this.budget.consume(span, raw.branches.length);
      useRaw = this.requireConcrete
        ? raw.branches.every((atom) => boundType(atom) !== undefined)
        : raw.branches.length === 1 &&
          first?.kind === "scalar" &&
          (typeof first.literal === "number" || typeof first.literal === "string");
    }

    let value = useRaw ? raw : this.field(owner, name, target).value;
    let path: Path = sourcePath;
    for (const key of reference.selectors ?? []) {
      const choices = this.requireConcrete
        ? value.branches
        : presentOperandBranches(value, (units) => {
            this.budget.consume(span, units);
          });
      const atom = choices[0];
      if (choices.length === 0) break;

      if (choices.length !== 1 || !atom) {
        return reject("unsupported", "A deferred CUE selector needs an unambiguous receiver", destination, [span]);
      }

      this.budget.consume(span);
      if (atom.kind === "struct" && typeof key === "string") {
        owner = this.frame(atom, path, owner);
        const field = atom.fields.get(key);
        if (!available(field)) {
          return reject("incomplete", `CUE field ${key} has no supplied value`, destination, [span]);
        }

        value = this.field(owner, key, field).value;
      } else if (atom.kind === "list" && typeof key === "number") {
        const item = atom.prefix[key];
        if (!item) return reject("incomplete", "A deferred CUE index needs a supplied element", destination, [span]);

        value = item;
      } else {
        return reject("type", "A deferred CUE selector cannot read this receiver", destination, [span]);
      }

      path = [...path, key];
    }
    return { value, path, parent: owner };
  }
}

export function resolveDeferred(value: Choice, requireConcrete = false): Choice {
  return new DeferredFields(requireConcrete).resolve(value, []);
}
