import { fail, limits, present } from "./ast.js";
import type { CueFile, Declaration, Expr, Span } from "./ast.js";
import { compileRegex } from "./regex.js";
import { bound, Budget, choice, conflict, meet, viable, withPresence } from "./value.js";
import type { Atom, Choice, FieldValue, Struct } from "./value.js";

type FieldDecl = Extract<Declaration, { kind: "field" }>;
type DefDecl = Extract<Declaration, { kind: "definition" | "embedding" }>;

export interface ProgramModel {
  readonly root: Choice;
  readonly definitions: ReadonlyMap<string, Choice>;
  readonly fields: ReadonlyMap<string, FieldValue>;
}

function declarationsByName<T extends { readonly name: string }>(declarations: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const declaration of declarations) {
    const existing = grouped.get(declaration.name);
    if (existing) {
      existing.push(declaration);
    } else {
      grouped.set(declaration.name, [declaration]);
    }
  }
  return grouped;
}

class Analyzer {
  private readonly budget = new Budget();
  private readonly closed = new Map<Choice, Choice>();
  private readonly active = new Set<string>();
  private readonly definitions = new Map<string, Choice>();
  private readonly fields = new Map<string, FieldValue>();
  private readonly defDecls: Map<string, DefDecl[]>;
  private readonly rootDecls: Map<string, FieldDecl[]>;

  constructor(
    private readonly declarations: readonly Declaration[],
    private readonly span: Span,
  ) {
    this.defDecls = declarationsByName(declarations.filter((d) => d.kind === "definition"));
    this.rootDecls = declarationsByName(declarations.filter((d) => d.kind === "field"));
  }

  model(): ProgramModel {
    for (const [name, declarations] of this.defDecls) {
      const value = this.definition(name, present(declarations[0]).span);
      if (!value.branches.some((atom) => viable(atom, this.budget))) {
        conflict(value);
      }
    }
    for (const [name, declarations] of this.rootDecls) {
      this.field(name, present(declarations[0]).span);
    }
    const root = this.struct(this.declarations, false, true, this.span);
    return { root: choice(root), fields: root.fields, definitions: this.definitions };
  }

  private resolve<T>(name: string, span: Span, get: () => T): T {
    if (this.active.has(name)) {
      fail("cycle", `Cyclic CUE reference ${name}`, span);
    }

    if (this.active.size >= limits.depth) {
      fail("limit", "CUE reference depth limit exceeded", span);
    }

    this.active.add(name);
    const value = get();
    this.active.delete(name);
    return value;
  }

  private definition(name: string, span: Span): Choice {
    const cached = this.definitions.get(name);
    if (cached) {
      return cached;
    }

    const declarations = this.defDecls.get(name);
    if (!declarations) {
      fail("reference", `Unknown CUE definition ${name}`, span);
    }

    return this.resolve(name, span, () => {
      let result = this.expr(present(declarations[0]).value, true, false);
      for (const declaration of declarations.slice(1)) {
        result = meet(result, this.expr(declaration.value, true, false), this.budget);
      }
      result = this.close(result, 0);
      this.definitions.set(name, result);
      return result;
    });
  }

  private field(name: string, span: Span): FieldValue {
    const cached = this.fields.get(name);
    if (cached) {
      return cached;
    }

    const declarations = this.rootDecls.get(name);
    if (!declarations) {
      fail("reference", `Unknown CUE field ${name}`, span);
    }

    return this.resolve(name, span, () => {
      const result = this.combineFields(declarations, false, true);
      this.fields.set(name, result);
      return result;
    });
  }

  private combineFields(fields: readonly FieldDecl[], closed: boolean, root: boolean): FieldValue {
    const first = present(fields[0]);
    let presence = first.presence;
    let value = this.expr(first.value, closed, root);
    for (const field of fields.slice(1)) {
      presence = withPresence(presence, field.presence);
      value = meet(value, this.expr(field.value, closed, root), this.budget);
    }
    return { value, presence };
  }

  private struct(declarations: readonly Declaration[], closed: boolean, root: boolean, span: Span): Struct {
    const fields = new Map<string, FieldValue>();
    let pattern: Choice | undefined;
    for (const declaration of declarations) {
      if (declaration.kind === "definition" && !root) {
        fail("unsupported", "Nested definitions are unsupported", declaration.span);
      }

      if (declaration.kind === "pattern") {
        if (pattern || declarations.length !== 1) {
          fail("unsupported", "Only a standalone [string] pattern is supported", declaration.span);
        }

        pattern = this.expr(declaration.value, closed, false);
      }

      if (declaration.kind === "embedding") {
        if (root || !closed) {
          fail("unsupported", "Embedding requires a closed struct definition", declaration.span);
        }

        const value = this.definition(declaration.name, declaration.span);
        const atom = value.branches[0];
        if (value.branches.length !== 1 || atom?.kind !== "struct" || atom.pattern) {
          fail("unsupported", "Embedding requires an unambiguous named struct with explicit fields", declaration.span);
        }

        for (const [name, field] of atom.fields) {
          if (fields.has(name)) {
            fail("unsupported", "Overlapping embedded fields are unsupported", declaration.span);
          }

          fields.set(name, field);
        }
      }
    }

    const groups = root ? this.rootDecls : declarationsByName(declarations.filter((d) => d.kind === "field"));
    for (const [name, group] of groups) {
      const first = present(group[0]);
      if (fields.has(name)) {
        fail("unsupported", "Overlapping embedded fields are unsupported", first.span);
      }

      fields.set(name, root ? this.field(name, first.span) : this.combineFields(group, closed, false));
    }
    return { kind: "struct", fields, pattern, closed: false, sources: [span] };
  }

  private *conjuncts(expressions: readonly Expr[]): Generator<Expr> {
    for (const expr of expressions) {
      if (expr.kind === "and") {
        yield* this.conjuncts(expr.values);
      } else {
        yield expr;
      }
    }
  }

  private close(value: Choice, depth: number): Choice {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      fail("limit", "CUE closure nesting limit exceeded", span);
    }

    const existing = this.closed.get(value);
    if (existing) {
      return existing;
    }

    const mapped = new Map<Atom, Atom>();
    for (const atom of value.branches) {
      let closed: Atom = atom;
      if (atom.kind === "struct" && !atom.closed) {
        const fields = new Map<string, FieldValue>();
        for (const [name, field] of atom.fields) {
          fields.set(name, { ...field, value: this.close(field.value, depth + 1) });
        }
        const pattern = atom.pattern && this.close(atom.pattern, depth + 1);
        closed = { ...atom, fields, pattern, closed: true };
      }

      if (atom.kind === "list") {
        const prefix = atom.prefix.map((item) => this.close(item, depth + 1));
        const rest = atom.rest && this.close(atom.rest, depth + 1);
        closed = { ...atom, prefix, rest };
      }

      mapped.set(atom, closed);
    }
    const result: Choice = {
      ...value,
      branches: [...mapped.values()],
      ...(value.defaults ? { defaults: value.defaults.map((atom) => present(mapped.get(atom))) } : {}),
      ...(value.lastMarked ? { lastMarked: value.lastMarked.map((atom) => present(mapped.get(atom))) } : {}),
    };
    this.closed.set(value, result);
    this.closed.set(result, result);
    return result;
  }

  private expr(expr: Expr, closed: boolean, root: boolean): Choice {
    this.budget.consume(expr.span);
    const sources = [expr.span];
    switch (expr.kind) {
      case "literal": {
        const value = expr.value;
        let type: "null" | "bool" | "string" | "int" = "int";
        if (value === null) {
          type = "null";
        } else if (typeof value === "boolean") {
          type = "bool";
        } else if (typeof value === "string") {
          type = "string";
        }

        return choice({ kind: "scalar", type, literal: value, sources });
      }
      case "primitive":
        return choice({ kind: "scalar", type: expr.type === "_" ? "any" : expr.type, sources });
      case "bound":
        return choice(bound(expr.op, expr.value, expr.span));
      case "regex":
        return choice({ kind: "scalar", type: "string", regex: [compileRegex(expr.pattern, expr.span)], sources });
      case "reference": {
        if (expr.name.startsWith("#")) {
          return this.definition(expr.name, expr.span);
        }

        if (!root) {
          fail("unsupported", "Ordinary references are supported only between package fields", expr.span);
        }

        if (this.rootDecls.get(expr.name)?.some((field) => !field.quoted) !== true) {
          fail("reference", `Unknown CUE field ${expr.name}`, expr.span);
        }

        const field = this.field(expr.name, expr.span);
        const atom = field.value.branches[0];
        if (
          field.presence !== "regular" ||
          field.value.branches.length !== 1 ||
          atom?.kind !== "scalar" ||
          !("literal" in atom)
        ) {
          fail("unsupported", "An ordinary reference must resolve to a concrete scalar field", expr.span);
        }

        return field.value;
      }
      case "struct":
        return choice(this.struct(expr.declarations, closed, false, expr.span));
      case "list":
        return choice({
          kind: "list",
          sources,
          prefix: expr.prefix.map((item) => this.expr(item, closed, false)),
          rest: expr.rest ? this.expr(expr.rest, closed, false) : undefined,
        });
      case "default":
        return fail("unsupported", "Default markers must be immediate disjunction alternatives", expr.span);
      case "and": {
        const conjuncts = this.conjuncts(expr.values);
        const first = conjuncts.next();
        if (first.done === true) {
          return fail("syntax", "Expected a CUE conjunct", expr.span);
        }

        let result = this.expr(first.value, closed, root);
        for (const operand of conjuncts) {
          result = meet(result, this.expr(operand, closed, root), this.budget);
        }
        return result;
      }
      case "or": {
        const branches: Atom[] = [];
        const defaults: Atom[] = [];
        const hasMarks = expr.values.some((operand) => operand.kind === "default");
        let nested = false;
        let unresolved = false;
        for (const operand of expr.values) {
          const marked = operand.kind === "default";
          const value = this.expr(marked ? operand.value : operand, closed, root);
          const surviving = value.branches.filter((atom) => viable(atom, this.budget));
          branches.push(...surviving);
          const inherited = value.branches.length > 1 ? value.defaults : undefined;
          unresolved ||= surviving.length > 0 && value.unresolvedDefaults === true;
          if (marked || (!hasMarks && inherited !== undefined)) {
            nested ||= inherited !== undefined;
            defaults.push(...(inherited ?? surviving).filter((atom) => surviving.includes(atom)));
          }

          if (branches.length > limits.alternatives) {
            fail("limit", "Too many disjunction alternatives", expr.span);
          }
        }

        return {
          branches,
          sources,
          ...(defaults.length > 0 ? { defaults } : {}),
          ...(nested ? { nestedDefaults: true } : {}),
          ...(unresolved ? { unresolvedDefaults: true } : {}),
        };
      }
    }
  }
}

export function analyze(files: readonly CueFile[]): ProgramModel {
  const first = files[0];
  if (!first) {
    throw new RangeError("At least one CUE source file is required");
  }

  const declarations: Declaration[] = [];
  for (const file of files) {
    if (file.packageName !== first.packageName || (files.length > 1 && file.packageName === undefined)) {
      fail("unsupported", "Composition requires files from a single named CUE package", file.span);
    }

    declarations.push(...file.declarations);
  }
  const model = new Analyzer(declarations, first.span).model();
  if (model.root.branches.length === 0) {
    conflict(model.root);
  }

  return model;
}
