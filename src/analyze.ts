import { fail, limits, present } from "./ast.js";
import type { CueFile, Declaration, Expr, FieldSelector, Span } from "./ast.js";
import { evaluate } from "./evaluate.js";
import { compileLabelPattern, labelPatternSource, labelSteps, literalLabels, testLabel } from "./label.js";
import { compileRegex } from "./regex.js";
import {
  bound,
  Budget,
  choice,
  closeLabels,
  joinSources,
  labelConstraint,
  meet,
  viable,
  withPresence,
} from "./value.js";
import type { Atom, Choice, FieldValue, LabelRule, SiblingReference, Struct } from "./value.js";

type FieldDecl = Extract<Declaration, { kind: "field" }>;
type DynamicFieldDecl = Extract<Declaration, { kind: "dynamicField" }>;
type PatternDecl = Extract<Declaration, { kind: "pattern" }>;
type DefDecl = Extract<Declaration, { kind: "definition" | "embedding" }>;
type StructExpr = Extract<Expr, { kind: "struct" }>;
type Reference = Extract<Expr, { kind: "reference" }>;
type Binding = readonly Declaration[];

interface Scope {
  readonly parent: Scope | undefined;
  readonly owner: Binding | undefined;
  readonly closed: boolean;
  readonly groups: Map<string, FieldDecl[]>;
  readonly patterns: readonly PatternDecl[];
  readonly names: ReadonlySet<string>;
  readonly hasEmbeddings: boolean;
  readonly fields: Map<string, FieldValue>;
  readonly dynamic?: {
    readonly pending: readonly DynamicFieldDecl[];
    readonly ordered: readonly (FieldDecl | DynamicFieldDecl)[];
    reads: Set<string> | undefined;
    materialized: boolean;
  };
}

interface Patterns {
  readonly pattern: Choice | undefined;
  readonly labelRules?: readonly LabelRule[];
}

interface ProjectionCheck {
  readonly binding: Binding;
  readonly parent: Scope | undefined;
  readonly name: string;
  readonly span: Span;
}

export interface ProgramModel {
  readonly root: Choice;
  readonly definitions: ReadonlyMap<string, Choice>;
  readonly deferred: boolean;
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

function namedField(declaration: DynamicFieldDecl, name: string): FieldDecl {
  const { presence, value, span } = declaration;

  return { kind: "field", name, quoted: true, presence, value, span };
}

function fieldScope(declarations: readonly Declaration[], closed: boolean, parent?: Scope, owner?: Binding): Scope {
  const ordered: (FieldDecl | DynamicFieldDecl)[] = [];
  const pending: DynamicFieldDecl[] = [];
  for (const declaration of declarations) {
    if (declaration.kind === "field") {
      ordered.push(declaration);
    } else if (declaration.kind === "dynamicField") {
      const { label } = declaration;
      if (label.kind === "literal" && typeof label.value === "string") {
        ordered.push(namedField(declaration, label.value));
      } else {
        ordered.push(declaration);
        pending.push(declaration);
      }
    }
  }
  const fields = ordered.filter((field) => field.kind === "field");

  return {
    parent,
    owner,
    closed,
    groups: declarationsByName(fields),
    patterns: declarations.filter((declaration) => declaration.kind === "pattern"),
    names: new Set(fields.filter((field) => !field.quoted).map((field) => field.name)),
    hasEmbeddings: declarations.some((declaration) => declaration.kind === "embedding"),
    fields: new Map(),
    ...(pending.length > 0 ? { dynamic: { pending, ordered, reads: undefined, materialized: false } } : {}),
  };
}

class Analyzer {
  private readonly budget = new Budget();
  private readonly closed = new Map<Choice, Choice>();
  private readonly viability = new WeakMap<Choice, boolean>();
  private readonly pendingProjections = new Map<Binding, ProjectionCheck>();
  // An ordinary struct operand retains its shape through aliases and conjunctions.
  // CUE treats closing a recursively closed reference or a disjunction differently.
  private readonly structOperands = new WeakSet<Choice>();
  private readonly shallowClosed = new WeakSet<Choice>();
  private readonly active = new Set<Binding>();
  private readonly scopes = new WeakMap<StructExpr, Scope>();
  private readonly patterns = new WeakMap<Scope, Patterns>();
  private readonly definitions = new Map<string, Choice>();
  private readonly defDecls: Map<string, DefDecl[]>;
  private readonly root: Scope;
  private deferred = false;

  constructor(
    private readonly declarations: readonly Declaration[],
    private readonly span: Span,
  ) {
    this.defDecls = declarationsByName(declarations.filter((d) => d.kind === "definition"));
    this.root = fieldScope(declarations, false);
  }

  model(): ProgramModel {
    this.materializeLabels(this.root);
    let invalidDefinition: Choice | undefined;
    for (const [name, declarations] of this.defDecls) {
      const value = this.definition(name, present(declarations[0]).span);
      if (!invalidDefinition && !this.hasValue(value)) {
        invalidDefinition = { branches: [], sources: value.sources };
      }
    }

    // Package export validates definitions. A named selection can still be
    // evaluated independently, or use bottom to prune an alternative.
    const root = this.struct(this.declarations, this.root, this.span);
    for (const { parent, name, span } of this.pendingProjections.values()) {
      const value = parent ? parent.fields.get(name)?.value : this.definitions.get(name);
      if (!value || !this.hasValue(value)) {
        fail("unsupported", "Selecting through an impossible or unresolved CUE struct is unsupported", span);
      }
    }

    return {
      root: invalidDefinition ?? choice(root),
      fields: root.fields,
      definitions: this.definitions,
      deferred: this.deferred,
    };
  }

  private resolve<T>(binding: Binding, name: string, span: Span, get: () => T): T {
    if (this.active.has(binding)) {
      fail("cycle", `Cyclic CUE reference ${name}`, span);
    }

    if (this.active.size >= limits.depth) {
      fail("limit", "CUE reference depth limit exceeded", span);
    }

    this.active.add(binding);
    try {
      return get();
    } finally {
      this.active.delete(binding);
    }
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

    return this.resolve(declarations, name, span, () => {
      let result = this.expr(present(declarations[0]).value, true, this.root, declarations);
      for (const declaration of declarations.slice(1)) {
        result = this.meet(result, this.expr(declaration.value, true, this.root, declarations));
      }
      result = this.close(result, 0);
      this.definitions.set(name, result);
      return result;
    });
  }

  private pattern(scope: Scope): Patterns | undefined {
    const first = scope.patterns[0];
    if (!first) {
      return undefined;
    }

    const known = this.patterns.get(scope);
    if (known) {
      return known;
    }

    return this.resolve(scope.patterns, "label patterns", first.span, () => {
      let pattern: Choice | undefined;
      const labelRules: LabelRule[] = [];
      for (const declaration of scope.patterns) {
        const { label } = declaration;
        const value = this.expr(declaration.value, scope.closed, scope);
        const matcher = compileLabelPattern(label, (span, units) => {
          this.budget.consume(span, units);
        });
        if (matcher.kind === "none") {
          fail("unsupported", "A label pattern that evaluates to bottom is unsupported", label.span);
        }

        if (matcher.kind === "all") {
          pattern = pattern ? this.meet(pattern, value, true) : value;
        } else {
          labelRules.push({ matcher, value });
        }
      }

      const result = { pattern, ...(labelRules.length > 0 ? { labelRules } : {}) };
      this.patterns.set(scope, result);

      return result;
    });
  }

  private fieldPattern(name: string, patterns: Patterns | undefined): Choice | undefined {
    return labelConstraint(name, patterns?.pattern, patterns?.labelRules, this.budget, 0);
  }

  private dynamicName(declaration: DynamicFieldDecl, scope: Scope): string {
    const { label } = declaration;
    const value = this.expr(label, scope.closed, scope);
    for (const branch of value.branches) {
      if (branch.kind !== "scalar") {
        fail("unsupported", "A dynamic label must resolve to a concrete string", label.span);
      }

      const size = typeof branch.literal === "string" ? branch.literal.length : 0;
      this.budget.consume(label.span, 1 + Math.ceil(size / 32));
    }

    const result = evaluate(value);
    if (!result.ok && result.error.code === "limit") {
      fail("limit", result.error.message, label.span);
    }

    if (!result.ok || typeof result.value !== "string") {
      fail("unsupported", "A dynamic label must resolve to a concrete string", label.span);
    }

    return result.value;
  }

  private redundantLabelWrite(scope: Scope, name: string, declaration: DynamicFieldDecl): boolean {
    const field = scope.fields.get(name);
    const current = field?.value.branches[0];
    const value = declaration.value;

    return (
      field?.presence === "regular" &&
      field.references === undefined &&
      field.value.branches.length === 1 &&
      current?.kind === "scalar" &&
      typeof current.literal === "string" &&
      value.kind === "literal" &&
      value.value === current.literal
    );
  }

  private materializeLabels(scope: Scope): void {
    const { dynamic } = scope;
    if (!dynamic || dynamic.materialized || dynamic.reads) {
      return;
    }

    const span = present(dynamic.pending[0]).label.span;
    this.resolve(dynamic.pending, "dynamic labels", span, () => {
      const reads = new Set<string>();
      const names = new Map<DynamicFieldDecl, string>();
      dynamic.reads = reads;
      try {
        for (const declaration of dynamic.pending) {
          names.set(declaration, this.dynamicName(declaration, scope));
        }

        const affected = new Set<string>();
        for (const [declaration, name] of names) {
          if (reads.has(name) && !this.redundantLabelWrite(scope, name, declaration)) {
            fail("unsupported", "A dynamic label cannot change a field used to resolve labels", declaration.label.span);
          }

          affected.add(name);
        }

        // Materializing labels never adds a lexical binding. Preserve group
        // identity for unaffected fields and source order within merged fields.
        const groups = declarationsByName(
          dynamic.ordered.map((field) =>
            field.kind === "field" ? field : namedField(field, present(names.get(field))),
          ),
        );
        for (const name of affected) {
          scope.groups.set(name, present(groups.get(name)));
          scope.fields.delete(name);
        }

        dynamic.materialized = true;
      } finally {
        dynamic.reads = undefined;
      }
    });
  }

  private field(scope: Scope, name: string, span: Span): FieldValue {
    this.materializeLabels(scope);
    scope.dynamic?.reads?.add(name);
    const cached = scope.fields.get(name);
    if (cached) {
      return cached;
    }

    const declarations = scope.groups.get(name);
    if (!declarations) {
      if (scope.dynamic?.reads) {
        fail("unsupported", "A dynamic label depends on a field whose label is unresolved", span);
      }

      fail("reference", `Unknown CUE field ${name}`, span);
    }

    return this.resolve(declarations, name, span, () => {
      const first = present(declarations[0]);
      let presence = first.presence;
      const references: SiblingReference[] = [];
      let value = this.fieldConstraint(first, scope, declarations, references);
      for (const declaration of declarations.slice(1)) {
        presence = withPresence(presence, declaration.presence);
        value = this.meet(value, this.fieldConstraint(declaration, scope, declarations, references));
      }
      const pattern = this.fieldPattern(name, this.pattern(scope));
      if (pattern) {
        value = this.meet(value, pattern, true);
      }

      const result = { presence, value, ...(references.length > 0 ? { references } : {}) };
      scope.fields.set(name, result);
      return result;
    });
  }

  private fieldConstraint(
    declaration: FieldDecl,
    scope: Scope,
    owner: Binding,
    references: SiblingReference[],
  ): Choice {
    const expr = declaration.value;
    if (expr.kind === "reference" && declaration.presence === "regular" && scope.parent !== undefined) {
      const target = this.sibling(expr, scope);
      if (target) {
        const known = scope.groups.has(target.name) ? this.field(scope, target.name, target.span) : undefined;
        const literal = known?.value.branches[0];
        if (
          known?.presence === "regular" &&
          known.references === undefined &&
          (known.value.branches.length === 0 ||
            (known.value.branches.length === 1 && literal?.kind === "scalar" && "literal" in literal))
        ) {
          return known.value;
        }

        this.deferred = true;
        references.push(target);
        return choice({ kind: "scalar", type: "any", sources: [expr.span] });
      }
    }

    return this.expr(expr, scope.closed, scope, owner);
  }

  private sibling(expr: Reference, scope: Scope): SiblingReference | undefined {
    const { name, selectors, span } = expr;
    if (selectors === undefined) {
      return scope.names.has(name) ? { name, span } : undefined;
    }

    if (selectors.length !== 1 || scope.owner === undefined || name.startsWith("#")) {
      return undefined;
    }

    const owner = this.lexicalScope(scope, name, span).groups.get(name);
    return owner === scope.owner ? selectors[0] : undefined;
  }

  private structScope(expr: StructExpr, parent: Scope, closed: boolean, owner?: Binding): Scope {
    const existing = this.scopes.get(expr);
    if (existing) {
      return existing;
    }

    const scope = fieldScope(expr.declarations, closed, parent, owner);
    this.scopes.set(expr, scope);
    return scope;
  }

  private findLexicalScope(start: Scope, name: string, span: Span): Scope | undefined {
    for (let scope: Scope | undefined = start; scope; scope = scope.parent) {
      this.budget.consume(span);
      if (scope.names.has(name)) {
        return scope;
      }
    }
    return undefined;
  }

  private lexicalScope(start: Scope, name: string, span: Span): Scope {
    return this.findLexicalScope(start, name, span) ?? fail("reference", `Unknown CUE field ${name}`, span);
  }

  private declaredChild(
    expr: Expr | undefined,
    parent: Scope,
    closed: boolean,
    label: FieldSelector,
    owner: Binding | undefined,
  ): Scope | undefined {
    if (expr?.kind !== "struct") {
      return undefined;
    }

    // Resolve a declared child before evaluating unrelated siblings.
    const scope = this.structScope(expr, parent, closed, owner);
    this.materializeLabels(scope);
    if (scope.groups.has(label.name)) {
      this.budget.consume(label.span);
      return scope;
    }

    if (!scope.hasEmbeddings && !scope.dynamic?.reads) {
      fail("reference", `Unknown CUE field ${label.name}`, label.span);
    }

    return undefined;
  }

  private fieldSelection(
    owner: Scope,
    name: string,
    span: Span,
    selectors: readonly FieldSelector[],
    start: number,
  ): FieldValue {
    const pending: ProjectionCheck[] = [];
    let scope = owner;
    let label = { name, span };
    let index = start;
    for (; index < selectors.length; index++) {
      this.materializeLabels(scope);
      const group = scope.groups.get(label.name);
      if (!group || scope.fields.has(label.name) || scope.patterns.length > 0) {
        break;
      }

      const next = present(selectors[index]);
      const declaration = group.length === 1 ? group[0] : undefined;
      const child = this.declaredChild(
        declaration?.presence === "regular" ? declaration.value : undefined,
        scope,
        scope.closed,
        next,
        group,
      );
      if (!child) {
        break;
      }

      scope.dynamic?.reads?.add(label.name);
      pending.push({ binding: group, parent: scope, name: label.name, span: next.span });
      scope = child;
      label = next;
    }

    const binding = scope.groups.get(label.name);
    if (index < selectors.length && binding && this.active.has(binding)) {
      fail("unsupported", "Selecting from a CUE field still being unified is unsupported", label.span);
    }

    const field = this.select(this.field(scope, label.name, label.span), selectors, index);
    if (field.value.branches.length > 0) {
      for (const projection of pending) {
        this.pendingProjections.set(projection.binding, projection);
      }
    }

    return field;
  }

  private hasValue(value: Choice): boolean {
    const known = this.viability.get(value);
    if (known !== undefined) {
      return known;
    }

    const possible = value.branches.some((atom) => viable(atom, this.budget));
    this.viability.set(value, possible);
    return possible;
  }

  private select(initial: FieldValue, selectors: readonly FieldSelector[], start: number): FieldValue {
    let field = initial;
    let impossibleParent: Span | undefined;
    for (let index = start; index < selectors.length; index++) {
      const { name, span } = present(selectors[index]);
      this.budget.consume(span);
      if (field.presence === "regular" && field.value.branches.length === 0) {
        return field;
      }

      const atom = field.value.branches[0];
      if (field.presence !== "regular" || field.value.branches.length !== 1 || atom?.kind !== "struct") {
        fail("unsupported", "A CUE field selector requires an unambiguous regular struct", span);
      }

      if (!this.hasValue(field.value)) {
        impossibleParent ??= span;
      }

      const next = atom.fields.get(name);
      if (!next) {
        if (impossibleParent) {
          fail("unsupported", "Selecting through an impossible CUE struct is unsupported", impossibleParent);
        }

        fail("reference", `Unknown CUE field ${name}`, span);
      }

      field = next;
    }

    // A child that is itself bottom stays bottom regardless of which enclosing
    // constraints have been evaluated. Other projections can depend on order.
    if (impossibleParent && field.value.branches.length !== 0) {
      fail("unsupported", "Selecting through an impossible CUE struct is unsupported", impossibleParent);
    }

    return field;
  }

  private definitionSelection(name: string, span: Span, path: readonly FieldSelector[]): FieldValue {
    const cached = this.definitions.get(name);
    if (cached) {
      return this.select({ presence: "regular", value: cached }, path, 0);
    }

    const group = this.defDecls.get(name);
    const declaration = group?.length === 1 ? group[0] : undefined;
    const first = present(path[0]);
    const scope = this.declaredChild(declaration?.value, this.root, true, first, group);
    if (scope && group) {
      const field = this.fieldSelection(scope, first.name, first.span, path, 1);
      if (field.value.branches.length > 0) {
        this.pendingProjections.set(group, { binding: group, parent: undefined, name, span });
      }

      return field;
    }

    if (group && this.active.has(group)) {
      fail("unsupported", "Selecting from a CUE definition still being unified is unsupported", span);
    }

    return this.select({ presence: "regular", value: this.definition(name, span) }, path, 0);
  }

  private reference(expr: Reference, scope: Scope, allowStruct = false): Choice {
    const { name, span, selectors } = expr;
    if (name.startsWith("#") && selectors === undefined) {
      return this.definition(name, span);
    }

    let field: FieldValue;
    let packageField = false;
    if (name.startsWith("#")) {
      field = this.definitionSelection(name, span, present(selectors));
    } else {
      const origin = this.lexicalScope(scope, name, span);
      packageField = origin === this.root;
      field = this.fieldSelection(origin, name, span, selectors ?? [], 0);
    }

    if (field.presence === "regular" && field.references === undefined && field.value.branches.length === 0) {
      return field.value;
    }

    const atom = field.value.branches[0];
    const concreteScalar = atom?.kind === "scalar" && "literal" in atom;
    const singleStruct = allowStruct && selectors === undefined && atom?.kind === "struct";
    if (singleStruct && !packageField) {
      fail("unsupported", "close() requires an unqualified package field for struct references", span);
    }

    if (
      field.presence !== "regular" ||
      field.references !== undefined ||
      field.value.branches.length !== 1 ||
      (!concreteScalar && !singleStruct)
    ) {
      fail("unsupported", "A CUE field reference must resolve to a concrete regular scalar", span);
    }

    return field.value;
  }

  private struct(declarations: readonly Declaration[], scope: Scope, span: Span): Struct {
    if (scope.dynamic?.reads) {
      fail("unsupported", "A dynamic label cannot read its containing struct before its labels resolve", span);
    }

    this.materializeLabels(scope);
    const fields = new Map<string, FieldValue>();
    const patterns = this.pattern(scope);
    for (const declaration of declarations) {
      if (declaration.kind === "definition" && scope.parent !== undefined) {
        fail("unsupported", "Nested definitions are unsupported", declaration.span);
      }

      if (declaration.kind === "embedding") {
        if (scope.parent === undefined || !scope.closed) {
          fail("unsupported", "Embedding requires a closed struct definition", declaration.span);
        }

        const value = this.definition(declaration.name, declaration.span);
        const atom = value.branches[0];
        if (value.branches.length !== 1 || atom?.kind !== "struct" || atom.pattern || atom.labelRules) {
          fail("unsupported", "Embedding requires an unambiguous named struct with explicit fields", declaration.span);
        }

        for (const [name, field] of atom.fields) {
          if (fields.has(name)) {
            fail("unsupported", "Overlapping embedded fields are unsupported", declaration.span);
          }

          const embedded = this.shallowClosed.has(value) ? { ...field, value: this.close(field.value, 1) } : field;
          const pattern = this.fieldPattern(name, patterns);
          fields.set(name, pattern ? { ...embedded, value: this.meet(embedded.value, pattern, true) } : embedded);
        }
      }
    }

    for (const [name, group] of scope.groups) {
      const first = present(group[0]);
      if (fields.has(name)) {
        fail("unsupported", "Overlapping embedded fields are unsupported", first.span);
      }

      fields.set(name, this.field(scope, name, first.span));
    }
    return { kind: "struct", fields, pattern: undefined, ...patterns, closed: false, sources: [span] };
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

  private structOperand(atom: Struct): Choice {
    const value = choice(atom);
    this.structOperands.add(value);
    return value;
  }

  private meet(left: Choice, right: Choice, fromPattern = false): Choice {
    const result = meet(left, right, this.budget, 0, fromPattern);
    if (this.structOperands.has(left) && this.structOperands.has(right)) {
      this.structOperands.add(result);
    }

    if (this.shallowClosed.has(left) || this.shallowClosed.has(right)) {
      this.shallowClosed.add(result);
    }

    return result;
  }

  private closeStruct(expr: Extract<Expr, { kind: "close" }>, closed: boolean, scope: Scope, owner?: Binding): Choice {
    if (this.findLexicalScope(scope, "close", expr.span)) {
      fail("unsupported", "Cannot call a field that shadows the close builtin", expr.span);
    }

    const value = this.expr(expr.value, closed, scope, owner, true);
    if (value.branches.length === 0) {
      return value;
    }

    if (value.branches.every((atom) => atom.kind === "list" || (atom.kind === "scalar" && atom.type !== "any"))) {
      return { branches: [], sources: joinSources([expr.span], value.sources) };
    }

    const atom = present(value.branches[0]);

    if (!this.structOperands.has(value) || value.branches.length !== 1 || atom.kind !== "struct") {
      fail(
        "unsupported",
        "close() requires a single struct from literals, conjunctions, or package field references",
        expr.span,
      );
    }

    const result = this.structOperand(closeLabels({ ...atom, sources: joinSources([expr.span], atom.sources) }));
    this.shallowClosed.add(result);
    return result;
  }

  private closeLabelRules(atom: Struct, depth: number): readonly LabelRule[] | undefined {
    if (!atom.labelRules) {
      return undefined;
    }

    const span = present(atom.sources[0]);
    const byMatcher = new Map<string, LabelRule>();
    for (const rule of atom.labelRules) {
      this.budget.consume(span);
      const source = labelPatternSource(rule.matcher);
      const previous = byMatcher.get(source);
      byMatcher.set(source, previous ? { ...previous, value: this.meet(previous.value, rule.value, true) } : rule);
    }

    // CUE combines overlapping structural rules before applying their shared
    // definition closure. Closing distinct rules independently can lose fields.
    const structural = (value: Choice) =>
      this.closed.get(value) !== value && value.branches.some((branch) => branch.kind !== "scalar");
    const composite: LabelRule[] = [];
    for (const rule of byMatcher.values()) {
      if (!structural(rule.value)) {
        continue;
      }

      let overlaps = atom.pattern !== undefined && structural(atom.pattern);
      for (const previous of composite) {
        this.budget.consume(span);
        const domain = literalLabels(rule.matcher) ?? literalLabels(previous.matcher);
        overlaps ||=
          domain === undefined ||
          domain.some((label) => {
            const steps = labelSteps(rule.matcher) + labelSteps(previous.matcher);
            this.budget.consume(span, steps * (1 + Math.ceil(label.length / 32)));

            return testLabel(rule.matcher, label) && testLabel(previous.matcher, label);
          });
        if (overlaps) {
          break;
        }
      }
      if (overlaps) {
        fail("unsupported", "Overlapping structural label patterns under recursive closure are unsupported", span);
      }

      composite.push(rule);
    }

    return [...byMatcher.values()].map((rule) => ({ ...rule, value: this.close(rule.value, depth + 1) }));
  }

  private close(value: Choice, depth: number): Choice {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      fail("limit", "CUE closure nesting limit exceeded", span);
    }

    // A close() conjunct at the definition root stops inherited closure here.
    // Its nested occurrences still inherit closure from an enclosing definition.
    if (depth === 0 && this.shallowClosed.has(value)) {
      this.structOperands.delete(value);
      return value;
    }

    const existing = this.closed.get(value);
    if (existing) {
      return existing;
    }

    const mapped = new Map<Atom, Atom>();
    for (const atom of value.branches) {
      let closed: Atom = atom;
      if (atom.kind === "struct") {
        const fields = new Map<string, FieldValue>();
        for (const [name, field] of atom.fields) {
          fields.set(name, { ...field, value: this.close(field.value, depth + 1) });
        }
        const labelRules = this.closeLabelRules(atom, depth);
        const pattern = atom.pattern && this.close(atom.pattern, depth + 1);
        closed = closeLabels({ ...atom, fields, pattern, ...(labelRules ? { labelRules } : {}) });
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

  private expr(expr: Expr, closed: boolean, scope: Scope, owner?: Binding, allowStructReference = false): Choice {
    this.budget.consume(expr.span);
    const sources = [expr.span];
    switch (expr.kind) {
      case "literal": {
        const value = expr.value;
        let type: "null" | "bool" | "string" | "int" | "float" = expr.decimal === true ? "float" : "int";
        if (value === null) {
          type = "null";
        } else if (typeof value === "boolean") {
          type = "bool";
        } else if (typeof value === "string") {
          type = "string";
        }

        return choice({ kind: "scalar", type, literal: value, sources });
      }
      case "bottom":
        return { branches: [], sources };
      case "primitive":
        return choice({ kind: "scalar", type: expr.type === "_" ? "any" : expr.type, sources });
      case "bound":
        return choice(bound(expr.op, expr.value, expr.span));
      case "regex":
        return choice({ kind: "scalar", type: "string", regex: [compileRegex(expr.pattern, expr.span)], sources });
      case "reference":
        return this.reference(expr, scope, allowStructReference);
      case "struct":
        return this.structOperand(
          this.struct(expr.declarations, this.structScope(expr, scope, closed, owner), expr.span),
        );
      case "close":
        return this.closeStruct(expr, closed, scope, owner);
      case "list":
        return choice({
          kind: "list",
          sources,
          prefix: expr.prefix.map((item) => this.expr(item, closed, scope)),
          rest: expr.rest ? this.expr(expr.rest, closed, scope) : undefined,
        });
      case "default":
        return fail("unsupported", "Default markers must be immediate disjunction alternatives", expr.span);
      case "and": {
        const conjuncts = this.conjuncts(expr.values);
        const first = conjuncts.next();
        if (first.done === true) {
          return fail("syntax", "Expected a CUE conjunct", expr.span);
        }

        let result = this.expr(first.value, closed, scope, owner, allowStructReference);
        for (const operand of conjuncts) {
          result = this.meet(result, this.expr(operand, closed, scope, owner, allowStructReference));
        }
        return result;
      }
      case "or": {
        const branches: Atom[] = [];
        const defaults: Atom[] = [];
        const hasMarks = expr.values.some((operand) => operand.kind === "default");
        let nested = false;
        let unresolved = false;
        let patternDefaults: Choice["patternDefaults"];
        let conjunctCount = 0;
        let markedConjunct = false;
        for (const operand of expr.values) {
          const marked = operand.kind === "default";
          const value = this.expr(marked ? operand.value : operand, closed, scope);
          const surviving = value.branches.filter((atom) => viable(atom, this.budget));
          branches.push(...surviving);
          const inherited = value.branches.length > 1 ? value.defaults : undefined;
          unresolved ||= surviving.length > 0 && value.unresolvedDefaults === true;
          if (surviving.length > 0 && value.disjunctiveConjuncts) {
            conjunctCount = Math.max(conjunctCount, value.disjunctiveConjuncts.count);
            markedConjunct ||= value.disjunctiveConjuncts.marked;
          }

          const state = value.patternDefaults;
          if (
            surviving.length > 0 &&
            state !== undefined &&
            (patternDefaults === undefined ||
              state === "ambiguous" ||
              (state === "marked" && patternDefaults === "unmarked"))
          ) {
            patternDefaults = state;
          }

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
          ...(patternDefaults !== undefined ? { patternDefaults } : {}),
          ...(conjunctCount > 1
            ? { disjunctiveConjuncts: { count: conjunctCount, marked: markedConjunct || defaults.length > 0 } }
            : {}),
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
  return new Analyzer(declarations, first.span).model();
}
