import { combineAlternatives } from "./disjunction.js";
import type { Alternative } from "./disjunction.js";
import { CueBytes } from "./bytes.js";
import { isDefinitionName, isHiddenFieldKey, isHiddenName, isScopedName } from "./field-name.js";
import { invalidInterpolationValue, literalInterpolation, renderInterpolation } from "./interpolation.js";
import { cyclicGroups } from "./recursive-graph.js";
import type { InterpolationPart } from "./interpolation.js";
import { checkLabelBinding } from "./label-binding.js";
import type { LabelPart } from "./label-binding.js";
import { authoredNumber, negate } from "./arithmetic.js";
import { applyArithmetic, arithmeticOperand, arithmeticResult, arithmeticSource, runArithmetic } from "./arithmetic-plan.js";
import type { ArithmeticExpression, ArithmeticStep, ArithmeticValue } from "./arithmetic-plan.js";
import { CueError, fail, limits, present } from "./ast.js";
import type {
  Bound,
  Comprehension,
  ComprehensionClause,
  CueFile,
  Declaration,
  Expr,
  FieldSelector,
  ImportDeclaration,
  IndexSelector,
  Presence,
  Selector,
  SliceSelector,
  Scalar,
  Span,
} from "./ast.js";
import { builtinLength, builtinOperand, fixedLength, incompatibleElementKinds } from "./builtins.js";
import { compare, equalityOperator, matchOperator, regexComparison } from "./comparison.js";
import type { ComparisonOperand, ComparisonTermPlan } from "./comparison.js";
import { checkComprehension, checkDeclarations, checkNames } from "./comprehension.js";
import { conditionalDomain, conditionalGuard, finiteLabel, oppositeBound, partitionGuard, reverseBound, stringLabelDomain } from "./conditional.js";
import type { FiniteLabel, GuardPartition, PartitionTest } from "./conditional.js";
import { concreteOperand } from "./concrete.js";
import { booleanValue, combineLogical } from "./predicate.js";
import { predeclaredType } from "./predeclared.js";
import type { PredicatePlan } from "./predicate.js";
import { hasCapturedDefinitions, inspectNestedDefinition, resolveCloseFields } from "./deferred.js";
import { checkJsonSchemaBeforeData } from "./json-validation.js";
import { isFinalValidationBudget } from "./final-validation.js";
import { evaluate } from "./evaluate.js";
import {
  compileLabelPattern,
  labelPartition,
  labelPatternSource,
  labelRegexWork,
  labelSteps,
  literalLabels,
  testLabel,
} from "./label.js";
import { authoredLiteralChoice } from "./literal-defaults.js";
import { definitionNeedsBranchEvaluation, hasListTests } from "./list-constraints.js";
import { isListLengthOperator, violatesPresentListLength } from "./list-length.js";
import { isNumeric, sameScalar } from "./numeric.js";
import { marshalJson } from "./json-marshal.js";
import type { FieldOrders } from "./json-marshal.js";
import { callJson, jsonMember, validateJson } from "./stdlib-json.js";
import { isNumericReducer } from "./stdlib-list-numeric.js";
import { callList, callMatchN, isListTransform, listTransformArity } from "./stdlib-list.js";
import { callStrings, isStringListFunction, scalarStringCall } from "./stdlib-strings.js";
import { classifyCallArgument, unresolvedCallArgument } from "./call-argument.js";
import type { CallArgumentKind } from "./call-argument.js";
import { isNestedScalarCall } from "./scalar-call.js";
import type { ScalarCallArgument, NestedScalarCall } from "./scalar-call.js";
import { callTime, durationConversion, timeMember } from "./stdlib-time.js";
import { authoredUniqueness, keyStability } from "./list-equality.js";
import {
  activateConditionalDefaults,
  activateConditionalGuards,
  bound,
  regexBound,
  Budget,
  capturedNestedDefinitions,
  conditionalGuardDefault,
  fieldReferenceSteps,
  choice,
  closeLabels,
  combineDefinitions,
  isDefinitionNamespace,
  inheritsListClosure,
  isBoundReference,
  isComputationReference,
  invalidDefinition,
  joinSources,
  labelConstraint,
  missingHiddenRequirement,
  meet,
  liveNestedDefinitions,
  presentOperandBranches,
  operandBranches,
  requireResolvedConditionalFields,
  replaceBranches,
  sameFieldReference,
  viable,
  withPresence,
} from "./value.js";
import type {
  Atom,
  Choice,
  ComprehensionReference,
  ConditionalGuard,
  Constraint,
  FieldValue,
  LabelRule,
  NestedDefinitions,
  AliasReference,
  FieldReference,
  ScalarCallReference,
  ScalarChoicePlan,
  ScalarChoiceReference,
  StringJoinInput,
  StringListReference,
  LengthReference,
  ListTransformReference,
  IndexedStep,
  IndexKey,
  OperandReference,
  RecursiveDefinition,
  Struct,
} from "./value.js";

type FieldDecl = Extract<Declaration, { kind: "field" }>;
type DynamicFieldDecl = Extract<Declaration, { kind: "dynamicField" }>;
type PatternDecl = Extract<Declaration, { kind: "pattern" }>;
type DefDecl = Extract<Declaration, { kind: "definition" }>;
type EmbeddingDecl = Extract<Declaration, { kind: "embedding" | "fileEmbedding" | "structEmbedding" }>;
type LetDecl = Extract<Declaration, { kind: "let" }>;
interface LetBinding {
  readonly declaration: LetDecl;
  value: Choice | undefined;
}
type StructExpr = Extract<Expr, { kind: "struct" }>;
type Reference = Extract<Expr, { kind: "reference" }>;
type BuiltinCall = Extract<Expr, { kind: "builtin" }>;
type Binding = readonly Declaration[];
interface ResolvedSlice {
  readonly range: readonly [start: number, end: number | undefined] | undefined;
  readonly span: Span;
}
type ResolvedSelector =
  | FieldSelector
  | { readonly key: string | number | undefined; readonly span: Span }
  | ResolvedSlice;
type SelectionContext = "live" | "definition" | "inline" | "importedField" | "importedDefinition";
interface EmbeddingClosure {
  readonly sources: readonly Span[];
  readonly recursive: boolean;
}

interface NamedEmbeddings {
  readonly fields: ReadonlyMap<string, readonly FieldValue[]>;
  readonly definitions: readonly Struct[];
  readonly lexicalScopes: ReadonlySet<symbol>;
  readonly hasEllipsis: boolean;
  readonly hasStruct: boolean;
  readonly remaining: readonly Choice[];
  readonly closure: EmbeddingClosure | undefined;
}

interface Scope {
  readonly token: symbol;
  readonly parent: Scope | undefined;
  readonly owner: Binding | undefined;
  readonly closed: boolean;
  readonly hasEllipsis: boolean;
  readonly groups: Map<string, FieldDecl[]>;
  readonly patterns: readonly PatternDecl[];
  readonly names: ReadonlySet<string>;
  readonly embeddings?: {
    readonly declarations: readonly EmbeddingDecl[];
    value?: NamedEmbeddings;
    reads?: Set<string>;
  };
  readonly fields: Map<string, FieldValue>;
  readonly definitionGroups: ReadonlyMap<string, DefDecl[]>;
  readonly hiddenConstraints?: ReadonlyMap<string, Exclude<Presence, "regular">>;
  readonly definitions: Map<string, Choice>;
  readonly definitionReads: Set<string>;
  readonly locals?: ReadonlyMap<string, () => Choice>;
  readonly lets?: ReadonlyMap<string, LetBinding>;
  readonly hasLabelBinding?: true;
  readonly labelBinding?: { readonly name: string; readonly token: symbol; used: boolean };
  readonly comprehensions?: {
    readonly declarations: readonly Comprehension[];
    fields: ReadonlyMap<string, readonly FieldValue[]> | undefined;
    reads: Set<string> | undefined;
    failure: readonly Span[] | undefined;
    embeddedClosure?: EmbeddingClosure;
    hasEllipsis?: true;
    nestedDefinitions?: NestedDefinitions;
    generatedPatterns?: readonly Patterns[];
    resolvedPatterns?: Patterns;
    producedStruct?: true;
    orderedPartition?: true;
  };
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

interface RecursiveGroup {
  readonly definitions: ReadonlySet<RecursiveDefinition>;
  readonly mandatory: Map<RecursiveDefinition, Set<RecursiveDefinition>>;
  readonly eager: Map<RecursiveDefinition, Set<RecursiveDefinition>>;
  remaining: number;
  preparing: boolean;
}

type RecursionEdge = "mandatory" | "optional" | "lazy";

interface ProjectionCheck {
  readonly binding: Binding;
  readonly definition?: true;
  readonly parent: Scope | undefined;
  readonly name: string;
  readonly span: Span;
}

export interface ProgramModel {
  readonly root: Choice;
  readonly definitions: ReadonlyMap<string, Choice>;
  readonly deferred: boolean;
  readonly hasConditionalFields: boolean;
  readonly hasDefinitionCaptures: boolean;
  readonly fields: ReadonlyMap<string, FieldValue>;
}

function directAnd(expr: Expr): boolean {
  return expr.kind === "builtin" && expr.name === "and";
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
  let lets: Map<string, LetBinding> | undefined;
  for (const declaration of declarations) {
    if (declaration.kind === "let") {
      (lets ??= new Map()).set(declaration.name, { declaration, value: undefined });
    } else if (declaration.kind === "field") {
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
  const comprehensions = declarations.filter((declaration) => declaration.kind === "comprehension");
  const embeddings = declarations.filter((declaration) =>
    declaration.kind === "embedding" || declaration.kind === "fileEmbedding" || declaration.kind === "structEmbedding",
  );
  const definitionGroups = declarationsByName(declarations.filter((declaration) => declaration.kind === "definition"));
  let hiddenConstraints: Map<string, Exclude<Presence, "regular">> | undefined;
  for (const [name, group] of definitionGroups) {
    const presence = group.reduce<Presence>(
      (current, declaration) => withPresence(current, declaration.hiddenPresence ?? "regular"),
      "optional",
    );
    if (presence !== "regular") (hiddenConstraints ??= new Map()).set(name, presence);
  }

  return {
    token: Symbol(),
    ...(parent?.hasLabelBinding === true ? { hasLabelBinding: true } : {}),
    parent,
    owner,
    closed,
    hasEllipsis: declarations.some((declaration) => declaration.kind === "ellipsis"),
    groups: declarationsByName(fields),
    patterns: declarations.filter((declaration) => declaration.kind === "pattern"),
    names: new Set(fields.filter((field) => !field.quoted).map((field) => field.name)),
    ...(embeddings.length > 0 ? { embeddings: { declarations: embeddings } } : {}),
    fields: new Map(),
    definitionGroups,
    ...(hiddenConstraints === undefined ? {} : { hiddenConstraints }),
    definitions: new Map(),
    definitionReads: new Set(),
    ...(lets ? { lets } : {}),
    ...(comprehensions.length > 0
      ? {
          comprehensions: { declarations: comprehensions, fields: undefined, reads: undefined, failure: undefined },
        }
      : {}),
    ...(pending.length > 0 ? { dynamic: { pending, ordered, reads: undefined, materialized: false } } : {}),
  };
}

export type ImportBinding = { readonly spec: ImportDeclaration } & (
  | { readonly model: ProgramModel }
  | { readonly standard: "strings" | "list" | "time" | "encoding/json" }
);

export type FileImports = ReadonlyMap<string, ImportBinding>;

export class AnalysisContext {
  constructor(
    readonly budget = new Budget(),
    readonly sharedComprehensionClosure = false,
  ) {}

  readonly closed = new WeakMap<Choice, Choice>();
  /** Named embeddings can recombine a shape before inherited recursive closure. */
  readonly beforeInheritedClosure = new WeakMap<Choice, Choice>();
  // Direct definition bodies can share one closure across authored layers.
  readonly authoredDefinitionBodies = new WeakMap<Choice, Choice>();
  // Struct closure and pattern provenance must travel with imported choices.
  readonly structOperands = new WeakSet<Choice>();
  readonly marshalFieldOrders = new WeakMap<Struct, FieldOrders>();
  /** Disjunctions whose struct operands have known closure provenance. */
  readonly closeDisjunctions = new WeakSet<Choice>();
  /** A directly nested close() reads the same materialized value. */
  readonly materializedCloseCalls = new WeakSet<Choice>();
  /** Materialized close() values acquire shallow closure at a definition root. */
  readonly shallowAfterMaterialization = new WeakSet<Choice>();
  readonly shallowClosed = new WeakSet<Choice>();
  readonly directStructs = new WeakSet<Struct>();
  readonly recursiveClosure = new WeakSet<Struct>();
  readonly shallowDefinitions = new WeakSet<Choice>();
  readonly composedPatternClosure = new WeakSet<Struct>();
  readonly closedConjunctions = new WeakSet<Choice>();
  nextPackageId = 0;
  hasShallowDefinitionsOrClosedConjunctions = false;
  hasUniqueItems = false;
  hasNestedDefinitions = false;
  hasDefinitionCaptures = false;
  hasConditionalFields = false;
  readonly beforePattern = new WeakMap<FieldValue, Choice>();
}

class Analyzer {
  private readonly budget: Budget;
  private readonly privateNamespace: string;
  private readonly viability = new WeakMap<Choice, boolean>();
  private staticLengthArguments: Map<BuiltinCall, { readonly scope: Scope; readonly value: Choice }> | undefined;
  private readonly pendingProjections = new Map<Binding, ProjectionCheck>();
  private readonly active = new Set<Binding | Expr | ComprehensionClause>();
  private readonly referencedScopes = new Set<symbol>();
  private readonly listItems = new WeakMap<Scope, WeakMap<Expr, Choice>>();
  private readonly scopes = new WeakMap<Scope, WeakMap<StructExpr, Scope>>();
  private readonly checkedComprehensions = new WeakSet<Expr>();
  private readonly shallowEmbeddingValues = new WeakSet<Choice>();
  private readonly checkedEmbeddedClosures = new WeakSet<Struct>();
  private readonly labelValues = new WeakSet<Expr>();
  private readonly scalarCycleReferences = new WeakMap<Scope, WeakSet<Reference>>();
  private readonly inspectedRecursiveScopes = new WeakSet<Scope>();
  private recursiveDefinitions?: WeakMap<
    Binding,
    {
      readonly definition: RecursiveDefinition;
      readonly group: RecursiveGroup;
      readonly edges: WeakSet<Reference>;
    }
  >;
  private readonly patterns = new WeakMap<Scope, Patterns>();
  private readonly root: Scope;
  private readonly fileLets = new Map<string, Scope>();
  private readonly importScope = fieldScope([], false);
  private deferred = false;
  private letEvaluation: { readsAuthoredNumber: boolean } | undefined;
  private hasLetDeclarations = false;

  constructor(
    private readonly declarations: readonly Declaration[],
    private readonly span: Span,
    private readonly imports: ReadonlyMap<string, FileImports>,
    private readonly context: AnalysisContext,
  ) {
    this.budget = context.budget;
    this.privateNamespace = (context.nextPackageId++).toString() + ":";
    this.root = fieldScope(declarations, false);
  }

  checkBindings(files: readonly CueFile[]): void {
    this.hasLetDeclarations = files.some((file) => file.hasLetDeclarations === true);

    for (const file of files) {
      const imports = this.imports.get(file.span.file);
      if (!imports && !file.hasLetDeclarations) {
        continue;
      }

      const used = new Set<string>();
      const localFields = new Set(
        file.declarations.flatMap((decl) => (decl.kind === "field" && !decl.quoted ? [decl.name] : [])),
      );
      const known = (name: string, span: Span, use = true) => {
        if (imports?.has(name) === true) {
          if (use) used.add(name);

          return "field";
        }

        if (localFields.has(name)) return "field";

        return this.findLexicalScope(this.root, name, span) !== undefined;
      };

      checkDeclarations(file.declarations, known, this.budget);

      for (const [alias, { spec }] of imports ?? []) {
        if (!used.has(alias)) {
          fail("reference", `Unused CUE import ${spec.path} as ${alias}`, spec.span);
        }
      }
    }

    for (const file of files) {
      if (file.declarations.some((declaration) => declaration.kind === "let")) {
        this.fileLets.set(
          file.span.file,
          fieldScope(
            file.declarations.filter((d) => d.kind === "let"),
            false,
            this.root,
          ),
        );
      }
    }
  }

  model(): ProgramModel {
    this.materializeLabels(this.root);
    let invalidDefinition: Choice | undefined;
    for (const [name, declarations] of this.root.definitionGroups) {
      const value = this.definition(this.root, name, present(declarations[0]).span);
      if (!invalidDefinition && !isHiddenName(name) && !this.hasValue(value)) {
        invalidDefinition = { branches: [], sources: value.sources };
      }
    }

    // Package export validates definitions. A named selection can still be
    // evaluated independently, or use bottom to prune an alternative.
    const root = this.struct(this.declarations, this.root, this.span);
    for (const { parent, definition, name, span } of this.pendingProjections.values()) {
      const value = definition ? (parent ?? this.root).definitions.get(this.definitionKey(name)) : parent?.fields.get(name)?.value;
      if (!value || !this.hasValue(value)) {
        fail("unsupported", "Selecting through an impossible or unresolved CUE struct is unsupported", span);
      }
    }

    const embeddings = this.root.embeddings?.value;
    const value = invalidDefinition ?? (this.root.comprehensions?.failure
      ? { branches: [], sources: this.root.comprehensions.failure }
      : this.embeddedStructValue(root, this.root, embeddings));
    const branch = value.branches.length === 1 ? value.branches[0] : undefined;
    let fields: ReadonlyMap<string, FieldValue> = root.fields;
    if (embeddings !== undefined && embeddings.remaining.length > 0) {
      const projected = new Map(root.fields);
      for (const name of projected.keys()) {
        this.budget.consume(this.span);
        const selected = branch?.kind === "struct" ? branch.fields.get(name) : undefined;
        if (selected) {
          projected.set(name, selected);
        } else if (this.residualEmbeddingAffects(embeddings, name)) {
          projected.delete(name);
        }
      }

      fields = projected;
    }

    return {
      root: value,
      fields,
      definitions: root.definitions ?? this.root.definitions,
      deferred: this.deferred,
      hasConditionalFields: this.context.hasConditionalFields,
      hasDefinitionCaptures: this.context.hasDefinitionCaptures,
    };
  }

  private embeddedStructValue(root: Struct, scope: Scope, embeddings: NamedEmbeddings | undefined): Choice {
    const base = choice(root);
    if (embeddings === undefined || embeddings.remaining.length === 0) return base;

    const span = present(root.sources[0]);
    if (embeddings.closure?.recursive === true) this.checkResidualEmbeddingOverlap(root, embeddings.remaining);

    const combined = this.foldConjunction(embeddings.remaining);
    if (
      embeddings.hasStruct ||
      scope.comprehensions?.producedStruct === true ||
      [...root.fields.values()].some((field) => field.presence !== "optional")
    ) {
      return this.finishEmbedding(this.meet(base, combined), embeddings.closure);
    }

    if (
      combined.branches.some((branch) => branch.kind !== "struct") &&
      (missingHiddenRequirement(root, this.budget) || invalidDefinition(root, this.budget, 0))
    ) {
      if (combined.branches.some((branch) => branch.kind === "struct")) {
        fail("unsupported", "A mixed-kind embedding needs to resolve the receiver's hidden constraints", span);
      }

      return base;
    }

    // Optional fields and patterns only restrict struct arms of an embedded value.
    const value = this.mapEmbeddingBranches(combined, (branch) => {
      if (branch.kind !== "struct") return branch;

      const merged = this.meet(base, choice(branch));
      return this.hasValue(merged) ? present(merged.branches[0]) : undefined;
    });
    return this.finishEmbedding(value, embeddings.closure);
  }

  private applyEmbeddingClosure(atom: Struct, closure: EmbeddingClosure): Struct {
    const sourced = { ...atom, sources: joinSources(atom.sources, closure.sources) };
    if (closure.recursive) return this.closeStructAtom(sourced, 0);

    const result = closeLabels(sourced);
    this.context.directStructs.add(result);
    return result;
  }

  private finishEmbedding(value: Choice, closure: EmbeddingClosure | undefined): Choice {
    if (!closure) return value;

    return this.mapEmbeddingBranches(value, (branch) =>
      branch.kind === "struct" ? this.applyEmbeddingClosure(branch, closure) : branch,
    );
  }

  private mapEmbeddingBranches(value: Choice, transform: (atom: Atom) => Atom | undefined): Choice {
    const { structuralProductHistory, structuralAlternativePlan, ...base } = value;
    const replacements = new Map<Atom, Atom>();
    for (const branch of value.branches) {
      this.budget.consume(present(branch.sources[0]));
      const mapped = transform(branch);
      if (mapped !== undefined) replacements.set(branch, mapped);
    }

    const result = replaceBranches(base, [...replacements.values()], replacements, this.budget);

    return {
      ...result,
      ...(structuralProductHistory === undefined ? {} :
        { structuralProductHistory: this.mapEmbeddingBranches(structuralProductHistory, transform) }),
      ...(structuralAlternativePlan === undefined ? {} : {
        structuralAlternativePlan: {
          ...structuralAlternativePlan,
          alternatives: structuralAlternativePlan.alternatives.map((alternative) => ({
            ...alternative, value: this.mapEmbeddingBranches(alternative.value, transform),
          })),
        },
      }),
    };
  }

  private checkResidualEmbeddingOverlap(root: Struct, values: readonly Choice[]): void {
    const hasComposite = (field: FieldValue) => field.value.branches.some((atom) => atom.kind !== "scalar");
    this.budget.consume(present(root.sources[0]), root.fields.size);
    const seen = new Map([...root.fields].map(([name, field]) => [name, hasComposite(field)]));
    for (const value of values) {
      const span = present(value.sources[0]);
      const contributed = new Map<string, boolean>();
      for (const branch of value.branches) {
        this.budget.consume(span);
        if (branch.kind !== "struct") continue;

        for (const [name, field] of branch.fields) {
          this.budget.consume(span, 1 + Math.ceil(name.length / 32) + field.value.branches.length);
          const composite = hasComposite(field);
          if (seen.has(name) && (composite || seen.get(name) === true)) {
            fail("unsupported", "An embedded struct alternative or pattern overlaps a composite field under recursive closure", span);
          }

          contributed.set(name, composite || contributed.get(name) === true);
        }
      }
      for (const [name, composite] of contributed) seen.set(name, composite);
    }
  }

  private residualEmbeddingAffects(embeddings: NamedEmbeddings, name: string): boolean {
    return embeddings.remaining.some((value) => value.branches.some((branch) => {
      this.budget.consume(present(branch.sources[0]));
      return branch.kind === "struct" && (branch.fields.has(name) || branch.pattern !== undefined || branch.labelRules !== undefined);
    }));
  }

  private resolve<T>(binding: Binding | Expr | ComprehensionClause, name: string, span: Span, get: () => T): T {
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

  private definitionKey(name: string): string {
    // Private declarations share identity within a package, including across its files.
    return isHiddenName(name) ? this.privateNamespace + name : name;
  }

  private definition(scope: Scope, name: string, span: Span): Choice {
    const key = this.definitionKey(name);
    const cached = scope.definitions.get(key);
    if (cached) {
      return cached;
    }

    const declarations = scope.definitionGroups.get(name);
    if (!declarations) {
      fail("reference", `Unknown CUE definition ${name}`, span);
    }

    this.registerRecursiveDefinitions(scope, span);
    const recursive = this.recursiveDefinitions?.get(declarations);
    const group = recursive?.group;

    if (group !== undefined && !group.preparing) {
      // A caller can refine this definition immediately, so every recursive
      // body must be available before the first member leaves the group.
      group.preparing = true;
      try {
        for (const member of group.definitions) {
          this.budget.consume(span);
          this.definition(scope, member.name, span);
        }
      } finally {
        group.preparing = false;
      }

      return present(scope.definitions.get(key));
    }

    return this.resolve(declarations, name, span, () => {
      const first = present(declarations[0]);
      const closed = first.hiddenField !== true || scope.closed;
      let result = this.expr(first.value, closed, scope, declarations);
      for (const declaration of declarations.slice(1)) {
        result = this.meet(result, this.expr(declaration.value, closed, scope, declarations));
      }

      const body = result;
      if (closed) result = this.close(result, 0);

      const nestedLive = scope.parent !== undefined && this.deferred && this.containsDeferredValues(result);
      const inspection = nestedLive ? inspectNestedDefinition(result, this.budget) : undefined;
      if (inspection) result = inspection.value;

      if (recursive !== undefined) {
        if (result.branches.length !== 1 || result.branches[0]?.kind !== "struct") {
          fail("unsupported", "A recursive CUE definition needs a single struct body", span);
        }

        const { group } = recursive;
        this.checkRecursiveDefinition(result, group, recursive.definition, "mandatory", 0);
        recursive.definition.body = result;

        if (--group.remaining === 0) this.checkRecursiveGroup(group, span);
      }

      if (closed && this.context.shallowClosed.has(result)) {
        // The same close() value can also be used directly, where it stays shallow.
        const definition: Choice = { ...result, importClosure: result.importClosure ?? "shallow" };
        this.context.shallowClosed.add(definition);
        this.context.hasShallowDefinitionsOrClosedConjunctions = true;
        this.context.shallowDefinitions.add(definition);
        if (this.context.closedConjunctions.has(result)) {
          this.context.closedConjunctions.add(definition);
        }

        result = definition;
      }

      this.context.hasNestedDefinitions ||= scope.parent !== undefined;
      if (nestedLive) liveNestedDefinitions.add(result);

      if (inspection?.captures === true) {
        capturedNestedDefinitions.add(result);
        this.context.hasDefinitionCaptures = true;
      }

      if (
        closed && scope.parent !== undefined && !isHiddenName(name) && !nestedLive && recursive === undefined &&
        declarations.every(({ value }) => this.directDefinitionBody(value, 0))
      ) {
        this.context.authoredDefinitionBodies.set(result, body);
      }

      scope.definitions.set(key, result);
      return result;
    });
  }

  private directDefinitionBody(expr: Expr, depth: number): boolean {
    this.budget.consume(expr.span);
    if (depth > limits.depth) fail("limit", "CUE definition nesting limit exceeded", expr.span);

    if (expr.kind === "and") return expr.values.every((value) => this.directDefinitionBody(value, depth + 1));

    return expr.kind === "struct" || expr.kind === "list" || expr.kind === "close";
  }

  private plainDefinitionBody(value: Choice, depth: number, withinEmbedding = false): boolean {
    const span = present(value.sources[0]);
    this.budget.consume(span, 1 + value.branches.length);
    if (depth > limits.depth) fail("limit", "CUE definition closure nesting limit exceeded", span);

    const atom = value.branches[0];
    if (value.branches.length !== 1 || atom?.kind === "scalar") {
      return (value.scalarAlternativePlan !== undefined ||
        (value.groupedDefaultMarks !== true && value.nestedDefaults !== true && value.unresolvedDefaults !== true &&
          (value.conjoinedDefaults === undefined || value.conjunctDefaultGroups !== undefined || value.branches.length === 1))) &&
        value.branches.every((branch) => branch.kind === "scalar" && branch.labelTerms === undefined);
    }

    if (!atom) return false;

    const plain = (child: Choice) => this.plainDefinitionBody(child, depth + 1, withinEmbedding);
    if (atom.kind === "list") {
      return !hasListTests(atom) && atom.sliceOrigin === undefined &&
        atom.prefix.every(plain) && (atom.rest === undefined || plain(atom.rest));
    }

    if (
      atom.kind !== "struct" || (withinEmbedding && atom.closed) ||
      atom.pattern !== undefined || atom.labelRules !== undefined ||
      atom.hiddenConstraints !== undefined || atom.lexicalScopes !== undefined ||
      atom.recursivelyScopedDefinitions !== undefined ||
      atom.conditionalGuards !== undefined || atom.deferredConditionalFields === true
    ) {
      return false;
    }

    for (const field of atom.fields.values()) {
      if (field.references !== undefined || field.defaultedGuard !== undefined || !plain(field.value)) return false;
    }

    for (const definition of atom.definitions?.values() ?? []) {
      const child = this.context.authoredDefinitionBodies.get(definition) ?? definition;
      if (liveNestedDefinitions.has(definition) || !plain(child)) return false;
    }

    return true;
  }

  mergeAuthoredDefinitions(left: Choice, right: Choice, depth: number): Choice | undefined {
    const before = this.context.authoredDefinitionBodies;
    const a = before.get(left);
    const b = before.get(right);
    if (!a || !b) return undefined;

    if (!this.plainDefinitionBody(a, depth) || !this.plainDefinitionBody(b, depth)) {
      fail("unsupported", "The nested CUE definition bodies require shared closure with unsupported constraints", present(a.sources[0]));
    }

    const retain = this.budget.retainScalarDefaultGroups;
    this.budget.retainScalarDefaultGroups = true;
    try {
      const body = this.meet(a, b, false, depth);
      const result = this.close(body, 0);
      before.set(result, body);
      return result;
    } finally {
      this.budget.retainScalarDefaultGroups = retain;
    }
  }

  private registerRecursiveDefinitions(scope: Scope, span: Span): void {
    if (this.inspectedRecursiveScopes.has(scope)) return;

    this.inspectedRecursiveScopes.add(scope);
    const structs = new Map<string, StructExpr>();
    for (const [name, declarations] of scope.definitionGroups) {
      this.budget.consume(span);
      const body = declarations[0]?.value;
      if (
        declarations.length === 1 &&
        declarations[0]?.hiddenField !== true &&
        scope.hiddenConstraints?.has(name) !== true &&
        body?.kind === "struct"
      ) {
        structs.set(name, body);
      }
    }

    const references = new Map<string, Reference[]>();
    const graph = new Map<string, Set<string>>();
    const visit = (value: Expr, hidden: ReadonlySet<string>, edges: Reference[]): void => {
      this.budget.consume(value.span);
      if (
        value.kind === "reference" &&
        value.selectors === undefined &&
        structs.has(value.name) &&
        !hidden.has(value.name)
      ) {
        edges.push(value);
      } else if (value.kind === "struct") {
        let local: Set<string> | undefined;
        for (const field of value.declarations) {
          this.budget.consume(field.span);
          if (field.kind === "definition" && structs.has(field.name)) {
            if (local === undefined) {
              this.budget.consume(field.span, hidden.size);
              local = new Set(hidden);
            }

            local.add(field.name);
          }
        }

        for (const field of value.declarations) {
          this.budget.consume(field.span);
          if (field.kind === "field" || field.kind === "pattern") {
            visit(field.value, local ?? hidden, edges);
          }
        }
      } else if (value.kind === "list") {
        for (const item of value.prefix) visit(item, hidden, edges);
        if (value.rest) visit(value.rest, hidden, edges);
      } else if (value.kind === "or") {
        for (const member of value.values) visit(member.kind === "default" ? member.value : member, hidden, edges);
      }
    };
    const visible = new Set<string>();
    for (const [name, body] of structs) {
      const edges: Reference[] = [];
      visit(body, visible, edges);
      references.set(name, edges);
      graph.set(name, new Set(edges.map((edge) => edge.name)));
    }

    for (const component of cyclicGroups(graph, this.budget, span)) {
      const members = new Map(
        component.map((name) => [name, { definition: { name }, edges: new WeakSet<Reference>() }]),
      );
      const group: RecursiveGroup = {
        definitions: new Set([...members.values()].map((member) => member.definition)),
        mandatory: new Map([...members.values()].map((member) => [member.definition, new Set()])),
        eager: new Map([...members.values()].map((member) => [member.definition, new Set()])),
        remaining: members.size,
        preparing: false,
      };
      this.recursiveDefinitions ??= new WeakMap();
      for (const [name, member] of members) {
        this.budget.consume(span);
        this.recursiveDefinitions.set(present(scope.definitionGroups.get(name)), { ...member, group });
        for (const edge of present(references.get(name))) {
          this.budget.consume(edge.span);
          members.get(edge.name)?.edges.add(edge);
        }
      }
    }
  }

  private checkRecursiveDefinition(
    value: Choice,
    group: RecursiveGroup,
    owner: RecursiveDefinition,
    edge: RecursionEdge,
    depth: number,
  ): void {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) fail("limit", "CUE recursive definition nesting limit exceeded", span);

    const check = (item: Choice, mode = edge) => {
      this.checkRecursiveDefinition(item, group, owner, mode, depth + 1);
    };
    for (const atom of value.branches) {
      this.budget.consume(span);
      if (atom.kind === "recursive" && group.definitions.has(atom.definition)) {
        if (edge === "mandatory") present(group.mandatory.get(owner)).add(atom.definition);

        if (edge !== "lazy") present(group.eager.get(owner)).add(atom.definition);
      }

      if (atom.kind === "scalar" && atom.labelTerms !== undefined) {
        fail("unsupported", "Label bindings inside recursive CUE definitions are unsupported", span);
      }

      if (atom.kind === "struct") {
        if (atom.conditionalGuards !== undefined || atom.deferredConditionalFields === true) {
          fail("unsupported", "Live conditional fields inside recursive CUE definitions are unsupported", span);
        }

        for (const field of atom.fields.values()) {
          check(field.value, edge === "mandatory" && field.presence === "optional" ? "optional" : edge);
        }

        if (atom.pattern) check(atom.pattern, "lazy");

        for (const rule of atom.labelRules ?? []) check(rule.value, "lazy");
      } else if (atom.kind === "list") {
        if (atom.matches !== undefined) {
          fail("unsupported", "list.MatchN inside recursive CUE definitions is unsupported", span);
        }

        for (const item of atom.prefix) check(item);
        if (atom.rest) check(atom.rest, "lazy");
      }
    }
  }

  private checkRecursiveGroup(group: RecursiveGroup, span: Span): void {
    if (cyclicGroups(group.mandatory, this.budget, span).length > 0) {
      fail("cycle", "A recursive CUE struct cycle needs an optional field, pattern, or open list tail", span);
    }

    // CUE can report a structural cycle on a mandatory edge that closes a
    // cycle through optional fields, depending on which definition it reads
    // first. List tails and patterns delay expansion independently of order.
    for (const component of cyclicGroups(group.eager, this.budget, span)) {
      const members = new Set(component);
      for (const source of component) {
        for (const target of present(group.mandatory.get(source))) {
          this.budget.consume(span);
          if (members.has(target)) {
            fail("unsupported", "A CUE cycle through optional and mandatory fields depends on evaluation order", span);
          }
        }
      }
    }
  }

  private recursiveReference(expr: Reference, scope: Scope): Choice | undefined {
    if (this.recursiveDefinitions === undefined || !isDefinitionName(expr.name) || expr.selectors !== undefined) {
      return undefined;
    }

    const origin = this.findLexicalScope(scope, expr.name, expr.span);
    const binding = origin?.definitionGroups.get(expr.name);
    const state = binding === undefined ? undefined : this.recursiveDefinitions.get(binding);
    if (state?.edges.has(expr) !== true) return undefined;

    return choice({ kind: "recursive", definition: state.definition, sources: [expr.span] });
  }

  private containsDeferredValues(
    value: Choice,
    spelling?: "derived" | "authored",
    seen = new WeakSet<Choice>(),
    depth = 0,
  ): boolean {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) fail("limit", "CUE deferred value inspection depth limit exceeded", span);

    if (seen.has(value)) return false;

    seen.add(value);
    const check = (child: Choice) => this.containsDeferredValues(child, spelling, seen, depth + 1);
    for (const atom of value.branches) {
      this.budget.consume(span);
      if (atom.kind === "recursive" && atom.definition.body !== undefined && check(atom.definition.body)) return true;

      if (
        spelling !== undefined &&
        atom.kind === "scalar" &&
        (atom.derivedNumberSpelling === true ||
          (spelling === "authored" && atom.type === "float" && typeof atom.numberText === "string"))
      ) {
        return true;
      }

      if (atom.kind === "struct") {
        if (spelling === undefined && hasCapturedDefinitions(atom)) return true;

        for (const field of atom.fields.values()) {
          if (field.references !== undefined || check(field.value)) return true;
        }
        if (atom.pattern && check(atom.pattern)) return true;

        if (atom.labelRules?.some((rule) => check(rule.value)) === true) return true;
      }

      if (atom.kind === "list" && (atom.prefix.some(check) || (atom.rest !== undefined && check(atom.rest)))) {
        return true;
      }
    }
    return false;
  }

  private pattern(scope: Scope): Patterns | undefined {
    const authored = this.authoredPatterns(scope);
    const comprehensions = scope.comprehensions;
    if (!comprehensions?.generatedPatterns) {
      return authored;
    }

    return (comprehensions.resolvedPatterns ??= this.mergePatterns(authored, comprehensions.generatedPatterns));
  }

  private mergePatterns(authored: Patterns | undefined, generated: readonly Patterns[]): Patterns {
    let pattern = authored?.pattern;
    const labelRules = [...(authored?.labelRules ?? [])];
    for (const contribution of generated) {
      if (contribution.pattern) {
        pattern = pattern ? this.meet(pattern, contribution.pattern, true) : contribution.pattern;
      }

      for (const rule of contribution.labelRules ?? []) {
        labelRules.push(rule);
      }
    }

    return { pattern, ...(labelRules.length > 0 ? { labelRules } : {}) };
  }

  private authoredPatterns(scope: Scope): Patterns | undefined {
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
        const binding = declaration.binding;
        const labelBinding = binding === undefined ? undefined : { name: binding.name, token: Symbol(), used: false };
        if (labelBinding) this.markLabelValues(declaration.value);

        const value = this.expr(
          declaration.value,
          scope.closed,
          labelBinding ? { ...fieldScope([], scope.closed, scope), hasLabelBinding: true, labelBinding } : scope,
        );
        const matcher = compileLabelPattern(label, (span, units) => {
          this.budget.consume(span, units);
        });
        if (matcher.kind === "none") {
          fail("unsupported", "A label pattern that evaluates to bottom is unsupported", label.span);
        }

        const bindings = labelBinding?.used === true ? new Set([labelBinding.token]) : undefined;
        if (matcher.kind === "all" && bindings === undefined) {
          pattern = pattern ? this.meet(pattern, value, true) : value;
        } else {
          if (bindings !== undefined) checkLabelBinding(value, bindings, this.budget);

          labelRules.push({
            matcher,
            value,
            ...(bindings === undefined ? {} : { bindings }),
          });
        }
      }

      const result = { pattern, ...(labelRules.length > 0 ? { labelRules } : {}) };
      this.patterns.set(scope, result);

      return result;
    });
  }

  private markLabelValues(expr: Expr): void {
    this.budget.consume(expr.span);
    if (expr.kind === "reference" && expr.selectors === undefined) {
      this.labelValues.add(expr);
    } else if (expr.kind === "interpolation") {
      this.labelValues.add(expr);
      for (const part of expr.parts) {
        if (typeof part !== "string") this.markLabelValues(part);
      }
    } else if (expr.kind === "arithmetic" && expr.terms.every(({ op }) => op === "+")) {
      this.labelValues.add(expr);
      this.markLabelValues(expr.first);
      for (const term of expr.terms) this.markLabelValues(term.value);
    } else if (expr.kind === "struct") {
      for (const declaration of expr.declarations) {
        this.budget.consume(declaration.span);
        if (declaration.kind === "field" || declaration.kind === "pattern") this.markLabelValues(declaration.value);
      }
    } else if (expr.kind === "list") {
      for (const item of expr.prefix) this.markLabelValues(item);

      if (expr.rest) this.markLabelValues(expr.rest);
    } else if (expr.kind === "and") {
      for (const operand of expr.values) this.markLabelValues(operand);
    }
  }

  private labelString(expr: Expr, scope: Scope): Choice | undefined {
    if (
      scope.hasLabelBinding !== true ||
      !this.labelValues.has(expr) ||
      (expr.kind !== "arithmetic" && expr.kind !== "interpolation")
    ) {
      return undefined;
    }

    const reads = new Map<Expr, NonNullable<Scope["labelBinding"]>>();
    const computed = new Set<Expr>();
    const inspect = (node: Expr): boolean => {
      this.budget.consume(node.span);
      if (!this.labelValues.has(node)) return false;

      if (node.kind === "reference") {
        const binding = this.findLexicalScope(scope, node.name, node.span)?.labelBinding;
        if (binding?.name !== node.name) return false;

        reads.set(node, binding);

        return true;
      }

      let dependent = false;
      if (node.kind === "arithmetic") {
        dependent = inspect(node.first);
        for (const term of node.terms) dependent = inspect(term.value) || dependent;
      } else if (node.kind === "interpolation") {
        for (const part of node.parts) dependent = (typeof part !== "string" && inspect(part)) || dependent;
      }

      if (dependent) computed.add(node);

      return dependent;
    };
    if (!inspect(expr)) return undefined;

    const parts: LabelPart[] = [];
    let length = 0;
    const append = (text: string, span: Span): void => {
      this.budget.consume(span, 1 + Math.ceil(text.length / 32));
      length += text.length;
      if (length > limits.string) fail("limit", "CUE computed label value exceeds the string limit", span);

      if (text.length > 0) parts.push(text);
    };
    const lower = (node: Expr, interpolation = false): boolean => {
      const binding = reads.get(node);
      if (binding !== undefined) {
        binding.used = true;
        parts.push(binding.token);

        return true;
      }

      if (computed.has(node)) {
        if (node.kind === "arithmetic") {
          return lower(node.first) && node.terms.every(({ value }) => lower(value));
        }

        if (node.kind === "interpolation") {
          for (const part of node.parts) {
            if (typeof part === "string") append(part, node.span);
            else if (!lower(part, true)) return false;
          }

          return true;
        }
      }

      const role = interpolation ? "interpolation operand" : "arithmetic operand";
      const operand = this.literalOperand(node, scope, role);
      const text = interpolation ? literalInterpolation(operand, node.span) : operand?.literal;
      if (typeof text !== "string") return false;

      append(text, node.span);

      return true;
    };

    const sources = [expr.span];
    if (!lower(expr)) return { branches: [], sources };

    return choice({ kind: "scalar", type: "string", labelTerms: [parts], sources });
  }

  private fieldPattern(name: string, patterns: Patterns | undefined): Choice | undefined {
    return labelConstraint(name, patterns?.pattern, patterns?.labelRules, this.budget, 0);
  }

  private dynamicName(declaration: DynamicFieldDecl, scope: Scope): string {
    const { label } = declaration;
    const value = directAnd(label) ? this.operandValue(label, scope) : this.expr(label, scope.closed, scope);
    for (const branch of value.branches) {
      if (branch.kind !== "scalar" || branch.type === "bytes") {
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

  private layeredChoice(
    declarations: readonly FieldDecl[],
    scope: Scope,
  ): ScalarChoiceReference | undefined {
    if (scope.parent === undefined || !declarations.some(({ value }) => value.kind === "and" || value.kind === "or")) {
      return undefined;
    }

    const expressions = declarations.map(({ value }) => value);
    const references = new Map<Expr, AliasReference>();
    const collect = (expr: Expr, inChoice: boolean, depth: number): void => {
      this.budget.consume(expr.span);
      if (depth > limits.depth) fail("limit", "CUE field choice nesting limit exceeded", expr.span);

      if (expr.kind === "or" || expr.kind === "and") {
        for (const item of expr.values) collect(item, inChoice || expr.kind === "or", depth + 1);

        return;
      }

      if (!inChoice) return;

      if (expr.kind === "default" || expr.kind === "sign") {
        collect(expr.value, true, depth + 1);
      } else if (expr.kind === "arithmetic") {
        collect(expr.first, true, depth + 1);
        for (const term of expr.terms) collect(term.value, true, depth + 1);
      } else if (expr.kind === "integerArithmetic") {
        collect(expr.left, true, depth + 1);
        collect(expr.right, true, depth + 1);
      } else if (expr.kind === "reference") {
        const source = this.definitionOperand(expr, scope);
        if (source !== undefined) references.set(expr, source);
      }
    };
    for (const expr of expressions) collect(expr, false, 0);

    if (references.size === 0) return undefined;

    const reads: OperandReference[] = [];
    const read = (expr: Expr) => {
      if (expr.kind !== "reference") return undefined;

      return references.get(expr) ?? this.definitionOperand(expr, scope);
    };
    const lower = (expr: Expr, depth: number): ScalarChoicePlan => {
      const { span } = expr;
      this.budget.consume(span);
      if (depth > limits.depth) fail("limit", "CUE field choice nesting limit exceeded", span);

      if (expr.kind === "or") {
        const operands = expr.values.map((item) => ({
          marked: item.kind === "default",
          plan: lower(item.kind === "default" ? item.value : item, depth + 1),
        }));
        return { kind: "or", operands, span };
      }

      if (expr.kind === "and") {
        const operands = Array.from(this.conjuncts(expr.values), (item) => lower(item, depth + 1));
        return { kind: "and", operands, span };
      }

      const source = read(expr);
      if (source !== undefined) {
        reads.push(source);
        return { kind: "definition", source, span };
      }

      if (expr.kind === "arithmetic" || expr.kind === "integerArithmetic" || expr.kind === "sign") {
        const arithmetic = this.arithmeticPlan(expr, scope, read);
        if (arithmetic !== undefined && arithmetic.reads.length > 0) {
          reads.push(...arithmetic.reads);
          return { kind: "arithmetic", steps: arithmetic.plan, span };
        }
      }

      const value = this.expr(expr, scope.closed, scope);
      if (value.branches.some((atom) => atom.kind !== "scalar")) {
        fail("unsupported", "A layered CUE field choice requires scalar alternatives", span);
      }

      return { kind: "value", value, span };
    };

    const span = present(declarations[0]).span;
    const operands = expressions.map((expr) => lower(expr, 0));
    const plan = operands.length === 1 ? present(operands[0]) : { kind: "and" as const, operands, span };
    this.registerArithmeticScopes(reads);
    this.deferred = true;
    return { operation: "scalarChoice", span, plan, reads };
  }

  private field(scope: Scope, name: string, span: Span, assemblingStruct = false): FieldValue {
    this.materializeComprehensions(scope);
    const embeddings = this.namedEmbeddings(scope);
    const embedded = embeddings?.fields.get(name);
    if (!assemblingStruct && embeddings && this.residualEmbeddingAffects(embeddings, name)) {
      fail("unsupported", "Reading a field narrowed by a disjunctive or patterned embedding requires branch-local evaluation", span);
    }

    this.materializeLabels(scope);
    scope.dynamic?.reads?.add(name);
    scope.comprehensions?.reads?.add(name);
    scope.embeddings?.reads?.add(name);
    const cached = scope.fields.get(name);
    if (cached) {
      return cached;
    }

    const declarations = scope.groups.get(name);
    const generated = scope.comprehensions?.fields?.get(name);
    if (embedded && generated) {
      fail("unsupported", "Overlapping CUE embeddings and generated fields require shared evaluation", span);
    }


    if (!declarations) {
      if (embedded) {
        return this.storeNamedField(scope, name, embedded);
      }

      if (generated) {
        const first = present(generated[0]);
        return this.storeField(scope, name, first, generated.slice(1));
      }

      if (scope.dynamic?.reads) {
        fail("unsupported", "A dynamic label depends on a field whose label is unresolved", span);
      }

      fail("reference", `Unknown CUE field ${name}`, span);
    }

    return this.resolve(declarations, name, span, () => {
      const first = present(declarations[0]);
      let presence = first.presence;
      const layered = this.layeredChoice(declarations, scope);
      const references: FieldReference[] = layered === undefined ? [] : [layered];
      let value = layered === undefined
        ? this.fieldConstraint(first, scope, declarations, references)
        : choice({ kind: "scalar", type: "any", sources: [layered.span] });
      for (const declaration of declarations.slice(1)) {
        presence = withPresence(presence, declaration.presence);
        if (layered === undefined) value = this.meet(value, this.fieldConstraint(declaration, scope, declarations, references));
      }

      if (
        references.every((reference): reference is ScalarCallReference =>
          reference.operation === "scalarCall" && reference.plan.fixed !== undefined)
      ) {
        for (const { plan } of references) value = this.meet(value, present(plan.fixed));

        references.length = 0;
      }

      const authored = { presence, value, ...(references.length > 0 ? { references } : {}) };

      return embedded
        ? this.storeNamedField(scope, name, embedded, authored)
        : this.storeField(scope, name, authored, generated);
    });
  }

  private storeField(scope: Scope, name: string, original: FieldValue, generated?: readonly FieldValue[]): FieldValue {
    let { presence, value } = original;
    const references = [...(original.references ?? [])];
    if (generated && generated.length > 0) {
      const originalGroupedDefaults = original.value.disjunctiveConjuncts?.marked === true;
      const seen = { alias: new Set<string>(), length: new Set<string>() };
      for (const reference of references) {
        if (reference.operation === undefined && reference.scope === undefined && reference.packageReceiver !== true) {
          seen.alias.add(reference.name);
        } else if (reference.operation === "length" && reference.scope === undefined) {
          seen.length.add(reference.name);
        }
      }
      for (const contribution of generated) {
        presence = withPresence(presence, contribution.presence);
        // An embedded choice may hide the order of several marked conjuncts from this merge.
        const groupedDefaults = originalGroupedDefaults || contribution.value.disjunctiveConjuncts?.marked === true;
        if (scope.comprehensions?.embeddedClosure || scope.comprehensions?.hasEllipsis) {
          this.checkEmbeddedOverlap(value, contribution.value);
        }

        value = this.meet(value, contribution.value, groupedDefaults, 0, true);
        for (const reference of contribution.references ?? []) {
          this.budget.consume(reference.span);
          if (
            isComputationReference(reference) ||
            reference.scope !== undefined ||
            (reference.operation === undefined && reference.packageReceiver === true) ||
            isBoundReference(reference)
          ) {
            const steps = fieldReferenceSteps(reference);
            this.budget.consume(reference.span, references.length * steps);
            if (!references.some((existing) => sameFieldReference(existing, reference))) references.push(reference);
          } else {
            const names = reference.operation === "length" ? seen.length : seen.alias;
            if (!names.has(reference.name)) {
              names.add(reference.name);
              references.push(reference);
            }
          }
        }
      }
    }

    const field = { presence, value, ...(references.length > 0 ? { references } : {}) };
    const result = this.applyFieldPattern(
      name,
      field,
      this.authoredPatterns(scope),
      scope.comprehensions?.generatedPatterns,
      scope.comprehensions?.embeddedClosure,
      generated !== undefined,
    );
    if (
      scope.closed &&
      (result.value !== value || (scope.groups.get(name)?.length ?? 0) > 1 || generated !== undefined) &&
      references.some((reference) => reference.operation === "jsonDecode") &&
      this.containsStruct(result.value, false)
    ) {
      fail("unsupported", "Live CUE JSON decoding with overlapping struct fields needs shared recursive closure", present(value.sources[0]));
    }

    const marked = this.markClosedAliasDestination(result);
    scope.fields.set(name, marked);
    return marked;
  }

  private markClosedAliasDestination(field: FieldValue): FieldValue {
    if (
      field.references?.some((reference) => reference.operation === undefined) !== true ||
      !this.containsStruct(field.value, true)
    ) {
      return field;
    }

    const references = field.references.map(
      (reference): FieldReference =>
        reference.operation === undefined ? { ...reference, closedDestination: true } : reference,
    );

    return { ...field, references };
  }

  private applyFieldPattern(
    name: string,
    field: FieldValue,
    authored: Patterns | undefined,
    generated?: readonly Patterns[],
    embeddedClosure?: EmbeddingClosure,
    colocated = false,
  ): FieldValue {
    const constraint = this.fieldPattern(name, authored);
    let value = field.value;
    const meetPattern = (match: Choice) => {
      if (embeddedClosure) {
        this.checkEmbeddedOverlap(value, match);
        if (embeddedClosure.recursive && this.isWildcard(match) && this.listContainsStruct(value)) {
          fail(
            "unsupported",
            "A wildcard pattern on an embedded CUE list requires deferred closure",
            present(match.sources[0]),
          );
        }
      }

      value = this.meet(value, match, true, 0, colocated || generated !== undefined);
    };
    if (!generated) {
      if (constraint) {
        meetPattern(constraint);
      }
    } else {
      const preferred: Choice[] = [];
      const apply = (match: Choice) => {
        if (
          match.defaults !== undefined ||
          match.disjunctiveConjuncts?.marked === true ||
          match.patternDefaults === "marked" ||
          match.patternDefaults === "ambiguous"
        ) {
          preferred.push(match);
        } else {
          meetPattern(match);
        }
      };
      if (constraint) {
        apply(constraint);
      }

      for (const group of generated) {
        this.budget.consume(present(field.value.sources[0]));
        const match = this.fieldPattern(name, group);
        if (match) {
          apply(match);
        }
      }

      // Unmarked constraints can eliminate defaults before their preferences interact.
      const hadFieldDefault =
        (field.value.defaults?.length ?? 0) > 0 ||
        field.value.disjunctiveConjuncts?.marked === true ||
        field.value.patternDefaults === "marked";
      const lostFieldDefault = hadFieldDefault && (value.defaults?.length ?? 0) === 0;
      const competingPatterns = preferred.length > 1 || (preferred[0]?.disjunctiveConjuncts?.count ?? 0) > 1;
      for (const match of preferred) {
        meetPattern(match);
      }

      if (lostFieldDefault && competingPatterns && value.branches.length > 1) {
        value = { ...value, patternDefaults: "ambiguous" };
      }
    }

    if (value === field.value) {
      return field;
    }

    const result = { ...field, value };
    this.context.beforePattern.set(result, field.value);
    return result;
  }

  private fieldConstraint(declaration: FieldDecl, scope: Scope, owner: Binding, references: FieldReference[]): Choice {
    const previous = this.staticLengthArguments;
    this.staticLengthArguments = undefined;
    try {
      const expr = this.liveLetExpression(declaration.value, scope) ?? declaration.value;
      const value = this.lowerFieldConstraint(expr, declaration, scope, owner, references);
      return this.markDerivedNumberSpelling(value, expr, scope);
    } finally {
      this.staticLengthArguments = previous;
    }
  }

  private lowerFieldConstraint(
    expr: Expr,
    declaration: FieldDecl,
    scope: Scope,
    owner: Binding,
    references: FieldReference[],
  ): Choice {
    const explicitSliceList = expr.kind === "and" && expr.values.some((term) => term.kind === "list");
    const operand = (value: Expr, allowPackageReceiver = false) =>
      this.labelString(value, scope) ??
      (scope.parent === undefined ? undefined : this.fieldBound(value, scope, references)) ??
      this.fieldRegex(value, scope, references) ??
      this.fieldArithmetic(value, scope, references) ??
      this.fieldPredicate(value, scope, references) ??
      this.fieldInterpolation(value, scope, references) ??
      this.fieldScalarCall(value, scope, owner, references) ??
      this.fieldStringList(value, scope, references) ??
      this.fieldStringJoin(value, scope, references) ??
      this.fieldJsonDecode(value, scope, references) ??
      this.fieldJsonMarshal(value, scope, references) ??
      this.fieldListSlice(value, scope, references, explicitSliceList) ??
      this.fieldListValidator(value, scope, references) ??
      this.fieldNumericReduction(value, scope, references) ??
      this.fieldListTransform(value, scope, references) ??
      this.fieldComprehension(value, scope, references) ??
      this.fieldLength(value, scope, references) ??
      this.fieldAlias(value, scope, references, allowPackageReceiver, expr.kind !== "and");

    if (scope.parent !== undefined && expr.kind === "and") {
      this.budget.consume(expr.span);

      const grouping = { listAlternatives: 0, hasFixedListTest: false, prunedListTest: false };
      const jsonClosureOperands: Choice[] = [];
      const hasListComputation = expr.values.some((term) => {
        if (term.kind !== "call") return false;

        const name = this.standardMember(term.callee, scope, "list");
        return isNumericReducer(name) || isListTransform(name);
      });
      const result = this.conjunction(expr.values, (value) => {
        const candidate = this.liveLetExpression(value, scope) ?? value;
        // A bare self-conjunct contributes no constraint to the computed result.
        if (hasListComputation && candidate.kind === "reference" && candidate.selectors === undefined &&
          scope.groups.get(candidate.name) === owner) {
          return choice({ kind: "scalar", type: "any", sources: [candidate.span] });
        }

        const constraint = operand(candidate) ?? this.expr(value, scope.closed, scope, owner);
        if (scope.closed && !(candidate.kind === "reference" && isDefinitionName(candidate.name))) {
          jsonClosureOperands.push(constraint);
        }

        if (constraint.branches.length > 1 && constraint.branches.some((branch) => branch.kind === "list")) {
          grouping.listAlternatives = Math.max(grouping.listAlternatives, constraint.branches.length);
        }

        grouping.hasFixedListTest ||= constraint.branches.some(hasListTests);
        grouping.prunedListTest ||= candidate.kind === "or" && constraint.branches.length < candidate.values.length &&
          this.hasListTestExpression(candidate, scope);

        return constraint;
      });
      if (
        (grouping.prunedListTest || (grouping.hasFixedListTest && grouping.listAlternatives > result.branches.length)) &&
        references.some((reference) =>
          reference.operation === "listValidator" || reference.operation === "stringList" || reference.operation === "stringJoin" ||
          reference.operation === "numericReduction" || reference.operation === "listTransform",
        )
      ) {
        fail("unsupported", "A fixed CUE list test pruned an alternative before a live list computation could resolve", expr.span);
      }

      if (references.some((reference) => reference.operation === "jsonDecode")) {
        if (jsonClosureOperands.some((operand) => this.containsStruct(operand, false))) {
          fail("unsupported", "Live CUE JSON decoding with an inline struct needs shared recursive closure", expr.span);
        }

        if (this.containsStruct(result, false)) {
          for (const [index, reference] of references.entries()) {
            if (reference.operation === "jsonDecode") {
              references[index] = { ...reference, plan: { ...reference.plan, independentShape: true as const } };
            }
          }
        }
      }

      return result;
    }

    return operand(expr, declaration.presence === "regular" && expr.kind !== "bound") ??
      this.expr(declaration.value, scope.closed, scope, owner);
  }

  private markDerivedNumberSpelling(value: Choice, expr: Expr, scope: Scope): Choice {
    const hasSpelling = (atom: Atom): atom is Constraint =>
      atom.kind === "scalar" && atom.type === "float" && typeof atom.numberText === "string";
    if (!value.branches.some(hasSpelling)) return value;

    const dependency = { local: false };
    checkNames(
      expr,
      (name, span) => {
        const origin = this.findLexicalScope(scope, name, span);
        if (
          origin &&
          origin !== this.root &&
          origin !== this.importScope &&
          !isScopedName(name) &&
          this.visibleLet(origin, name, span) === undefined
        ) {
          dependency.local = true;
        }

        return true;
      },
      this.budget,
      true,
    );
    if (!dependency.local) return value;

    const mapped = new Map<Atom, Atom>();
    const replace = (atom: Atom): Atom => {
      if (!hasSpelling(atom) || atom.derivedNumberSpelling === true) return atom;

      let replacement = mapped.get(atom);
      if (!replacement) {
        replacement = { ...atom, derivedNumberSpelling: true };
        mapped.set(atom, replacement);
      }

      return replacement;
    };

    return {
      ...value,
      branches: value.branches.map(replace),
      ...(value.defaults ? { defaults: value.defaults.map(replace) } : {}),
      ...(value.lastMarked ? { lastMarked: value.lastMarked.map(replace) } : {}),
      ...(value.pendingListDefaults ? { pendingListDefaults: value.pendingListDefaults.map(replace) } : {}),
    };
  }

  private fieldInterpolation(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (expr.kind !== "interpolation" || scope.parent === undefined) return undefined;

    const sources = new Map<Expr, OperandReference>();
    const arithmeticParts = new Map<Expr, ArithmeticExpression>();
    const calls = new Map<Expr, NestedScalarCall>();
    let arithmeticCalls = false;
    const authored = new Map<OperandReference, string>();
    const resolved = new Map<Expr, Choice>();
    const derivedSpelling: Span[] = [];
    for (const part of expr.parts) {
      if (typeof part === "string") continue;

      const operand = this.liveLetExpression(part, scope) ?? part;
      if (operand.kind === "arithmetic" || operand.kind === "integerArithmetic" || operand.kind === "sign") {
        const arithmetic = this.arithmeticPlan(operand, scope, (node) =>
          this.deferredOperand(node, scope, {
            definitions: true,
            interpolation: { derivedSpelling: () => derivedSpelling.push(node.span) },
          }),
          (node, depth) => this.arithmeticCallOperand(node, scope, depth),
        );
        if (arithmetic !== undefined) {
          const hasCall = arithmetic.plan.some((step) => step.kind === "call");
          if (hasCall || arithmetic.reads.length > 0) {
            arithmeticCalls ||= hasCall;
            this.registerArithmeticScopes(arithmetic.reads);
            arithmeticParts.set(part, { kind: "arithmetic", steps: arithmetic.plan, span: part.span });
          }
        }

        continue;
      }

      if (operand.kind === "call") {
        const call = this.arithmeticCallOperand(operand, scope, 0);
        if (call !== undefined) {
          calls.set(part, call);
          continue;
        }
      }

      if (part.kind !== "reference" && part.kind !== "builtin") continue;

      const source = this.deferredOperand(part, scope, {
        definitions: true,
        interpolation: {
          resolved: (value) => {
            resolved.set(part, value);
          },
          preserveSpelling: (binding, text) => {
            authored.set(binding, text);
          },
          derivedSpelling: () => derivedSpelling.push(part.span),
        },
      });
      if (source !== undefined) sources.set(part, source);
    }

    if (sources.size === 0 && arithmeticParts.size === 0 && calls.size === 0) return this.interpolate(expr, scope, resolved);

    const unstable = derivedSpelling[0];
    if (unstable) {
      fail(
        "unsupported",
        "Deferred CUE interpolation cannot track numeric spelling through an eager expression",
        unstable,
      );
    }

    this.budget.consume(expr.span, expr.parts.length);
    const plan = expr.parts.map((part): InterpolationPart => {
      if (typeof part === "string") return part;

      const expression = arithmeticParts.get(part) ?? calls.get(part);
      if (expression !== undefined) return expression;

      const source = sources.get(part);
      if (source !== undefined) {
        if (source.scope !== undefined) this.referencedScopes.add(source.scope);

        return source;
      }

      if (
        part.kind === "reference" &&
        part.selectors?.some(
          (selector) => !("name" in selector) && (!("index" in selector) || selector.index.kind !== "literal"),
        ) === true
      ) {
        fail("unsupported", "A deferred CUE interpolation needs a static selector path", part.span);
      }

      const fixedLength = part.kind === "builtin" && part.name === "len" && !this.builtinShadowed(part, scope);
      if (part.kind !== "literal" && part.kind !== "reference" && !fixedLength) {
        checkNames(
          part,
          (name, span) => {
            const origin = this.findLexicalScope(scope, name, span);
            if (origin && origin !== this.root && origin !== this.importScope && !isScopedName(name)) {
              fail("unsupported", "A deferred CUE interpolation needs a direct local operand", span);
            }

            return origin !== undefined;
          },
          this.budget,
        );
      }

      const literal = this.literalOperand(part, scope, "interpolation operand", resolved.get(part));
      return literal?.literal === null ? invalidInterpolationValue : literalInterpolation(literal, part.span);
    });

    const authoredText =
      arithmeticParts.size === 0 && calls.size === 0 && authored.size === sources.size
        ? renderInterpolation(plan, (part) => {
            if (typeof part === "string") return part;

            if (typeof part === "object" && !arithmeticSource(part) && !isNestedScalarCall(part)) return authored.get(part);

            return undefined;
          }, expr.span, this.budget)
        : undefined;
    this.deferred = true;
    references.push({
      operation: "interpolation",
      span: expr.span,
      plan,
      ...(arithmeticCalls || calls.size > 0 ? { hasScalarCalls: true as const } : {}),
      ...(authoredText === undefined ? {} : { authored: { text: authoredText, used: false } }),
    });
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private standardMember(callee: Expr, scope: Scope, module: "encoding/json" | "list" | "strings" | "time") {
    if (
      callee.kind !== "reference" ||
      callee.selectors?.length !== 1 ||
      this.lexicalScope(scope, callee.name, callee.span) !== this.importScope
    ) {
      return undefined;
    }

    const binding = this.imports.get(callee.span.file)?.get(callee.name);
    if (binding === undefined || !("standard" in binding) || binding.standard !== module) return undefined;

    const member = this.selectorField(this.resolveSelector(present(callee.selectors[0]), scope));
    return member?.name;
  }

  private scalarFunction(expr: Extract<Expr, { kind: "call" }>, scope: Scope) {
    const name = this.standardMember(expr.callee, scope, "strings");

    if (name !== undefined) return scalarStringCall(name);

    const time = this.standardMember(expr.callee, scope, "time");
    return time === undefined ? undefined : durationConversion(time);
  }

  private listValidatorOperator(expr: Extract<Expr, { kind: "call" }>, scope: Scope) {
    const name = this.standardMember(expr.callee, scope, "list");

    return name !== undefined && (name === "Contains" || isListLengthOperator(name)) ? name : undefined;
  }

  private hasListTestExpression(expr: Expr, scope: Scope, depth = 0): boolean {
    this.budget.consume(expr.span);
    if (depth > limits.depth) fail("limit", "CUE list validator inspection depth limit exceeded", expr.span);

    if (expr.kind === "and" || expr.kind === "or") {
      return expr.values.some((term) => this.hasListTestExpression(term, scope, depth + 1));
    }

    if (expr.kind !== "call" && expr.kind !== "reference") return false;

    const name = this.standardMember(expr.kind === "call" ? expr.callee : expr, scope, "list");
    if (name === undefined) return false;

    const count = expr.kind === "call" ? expr.arguments.length : 0;
    if (name === "UniqueItems" || name === "IsSortedStrings") return count === 0;

    return name === "MatchN" ? count === 2 : (name === "Contains" || isListLengthOperator(name)) && count === 1;
  }

  private fieldListValidator(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (expr.kind !== "call" || scope.parent === undefined || expr.arguments.length !== 1) return undefined;

    const operator = this.listValidatorOperator(expr, scope);
    if (operator === undefined) return undefined;

    const argument = present(expr.arguments[0]);
    const expression = this.liveLetExpression(argument, scope) ?? argument;
    let operand: OperandReference | ArithmeticExpression | undefined = this.deferredOperand(
      expression, scope, { structural: operator === "Contains" },
    );
    if (operand !== undefined) {
      this.registerArithmeticScopes([operand]);
    } else if (expression.kind === "arithmetic" || expression.kind === "integerArithmetic" || expression.kind === "sign") {
      const arithmetic = this.arithmeticPlan(expression, scope, (node) => this.deferredOperand(node, scope));
      if (arithmetic !== undefined && arithmetic.reads.length > 0) {
        this.registerArithmeticScopes(arithmetic.reads);
        operand = { kind: "arithmetic", steps: arithmetic.plan, span: argument.span };
      }
    }

    if (operand === undefined) return undefined;

    this.deferred = true;
    references.push({ operation: "listValidator", span: expr.span, plan: { operator, operand } });

    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private liveListSource(argument: Expr, scope: Scope): AliasReference | undefined {
    const candidate = this.liveLetExpression(argument, scope) ?? argument;
    const indexed = candidate.kind === "reference" ? this.indexedReference(candidate, scope, true) : undefined;
    const source = indexed !== undefined && !("kind" in indexed)
      ? indexed
      : this.deferredOperand(indexed ?? candidate, scope, { structural: true });
    if (source === undefined || source.operation !== undefined) return undefined;

    this.registerArithmeticScopes([source]);
    return source;
  }

  private fieldNumericReduction(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (expr.kind !== "call" || scope.parent === undefined || expr.arguments.length !== 1) return undefined;

    const name = this.standardMember(expr.callee, scope, "list");
    if (!isNumericReducer(name)) return undefined;

    const argument = present(expr.arguments[0]);
    const candidate = this.liveLetExpression(argument, scope) ?? argument;
    const input = this.liveListSource(candidate, scope) ?? this.listTransformReference(candidate, scope);
    if (input === undefined) return undefined;

    this.deferred = true;
    references.push({ operation: "numericReduction", span: expr.span, plan: { name, input } });
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private fieldListTransform(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (scope.parent === undefined) return undefined;

    const reference = this.listTransformReference(expr, scope);
    if (reference === undefined) return undefined;

    this.deferred = true;
    references.push(reference);
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private listTransformReference(expr: Expr, scope: Scope): ListTransformReference | undefined {
    try {
      const plan = this.listTransformPlan(expr, scope, 0);
      return plan === undefined ? undefined : { operation: "listTransform", span: expr.span, plan };
    } catch (error) {
      if (error instanceof CueError && error.diagnostic.code === "cycle") {
        fail("unsupported", "A cyclic CUE list transform needs a supplied-value fixpoint", expr.span);
      }

      throw error;
    }
  }

  private listTransformPlan(expr: Expr, scope: Scope, depth: number): ListTransformReference["plan"] | undefined {
    if (expr.kind !== "call") return undefined;

    const name = this.standardMember(expr.callee, scope, "list");
    if (!isListTransform(name) || expr.arguments.length !== listTransformArity(name)) return undefined;

    if (depth > limits.depth) fail("limit", "CUE list transform exceeds the nesting limit", expr.span);

    this.budget.consume(expr.span);
    const argument = present(expr.arguments[0]);
    const candidate = this.liveLetExpression(argument, scope) ?? argument;
    const nested = this.listTransformPlan(candidate, scope, depth + 1);
    const source = nested?.source ?? this.liveListSource(candidate, scope);
    const operands = expr.arguments.slice(1);
    const reads = operands.map((item) => this.scalarCallRead(item, scope, 0));
    if (source === undefined && reads.every((read) => read === undefined)) return undefined;

    const args = operands.map((item, index) => reads[index] ?? this.fixedCallArgument(item, scope, "int"));

    return {
      source: source ?? this.operandValue(argument, scope, true),
      steps: [...(nested?.steps ?? []), { name, span: expr.span, arguments: args }],
    };
  }

  private fieldComprehension(
    expr: Expr,
    scope: Scope,
    references: FieldReference[],
    destinationFields?: ReadonlySet<string>,
  ): Choice | undefined {
    if (scope.parent === undefined || (expr.kind !== "comprehensionList" && expr.kind !== "struct")) return undefined;

    if (
      expr.kind === "struct" &&
      expr.declarations.length > 1 &&
      expr.declarations.some((declaration) => declaration.kind === "comprehension")
    ) {
      const deferred: FieldReference[] = [];
      const authored: Declaration[] = [];
      const local = new Set<string>();
      for (const declaration of expr.declarations) {
        this.budget.consume(declaration.span);
        if (declaration.kind === "field" && !declaration.quoted) local.add(declaration.name);
      }

      for (const declaration of expr.declarations) {
        this.budget.consume(declaration.span);
        if (
          declaration.kind !== "comprehension" ||
          this.fieldComprehension({ ...expr, declarations: [declaration] }, scope, deferred, local) === undefined
        ) {
          authored.push(declaration);
        }
      }

      if (deferred.length === 0) return undefined;

      if (
        authored.some(
          (declaration) =>
            declaration.kind !== "field" &&
            declaration.kind !== "pattern" &&
            declaration.kind !== "ellipsis" &&
            declaration.kind !== "comprehension",
        )
      ) {
        fail(
          "unsupported",
          "A deferred CUE map comprehension needs ordinary fields and patterns in its destination",
          expr.span,
        );
      }

      for (const declaration of authored) {
        if (declaration.kind !== "comprehension") continue;

        checkComprehension(
          declaration,
          (name, span, use) => {
            if (use === false || predeclaredType(name) !== undefined) return false;

            fail("unsupported", "A colocated CUE comprehension needs a static source", span);
          },
          this.budget,
        );
      }

      const authoredValue =
        authored.length > 0
          ? this.expr({ ...expr, declarations: authored }, scope.closed, scope)
          : choice({ kind: "scalar", type: "any", sources: [expr.span] });
      if (!this.plainComprehensionDestination(authoredValue, 0)) {
        fail("unsupported", "A colocated CUE map needs an ordinary destination to share closure", expr.span);
      }

      const steps = deferred.flatMap((reference) => reference.operation === "comprehension" ? reference.plan.steps : []);
      references.push({
        operation: "comprehension",
        span: expr.span,
        plan: {
          shape: "struct",
          steps: [{
            sources: steps.flatMap((step) => step.sources),
            ...(authored.length === 0 ? {} : { hasAuthoredDestination: true as const }),
            expand(inputs, closure, destination, budget) {
              const replay = new Analyzer([], expr.span, new Map(), new AnalysisContext(budget, true));
              const mode = closure === "open" ? "open" : "deferred";
              let combined = authoredValue;
              let position = 0;
              for (const step of steps) {
                const end = position + step.sources.length;
                const generated = step.expand(inputs.slice(position, end), mode, undefined, budget);
                position = end;
                combined = replay.meetComprehensionDestination(combined, generated, true);
              }

              if (destination !== undefined) combined = replay.meetComprehensionDestination(destination, combined);

              return closure === "apply" ? replay.close(combined, 0) : combined;
            },
          }],
        },
      });
      return choice({ kind: "scalar", type: "any", sources: [expr.span] });
    }

    const items = expr.kind === "comprehensionList" ? expr.prefix : expr.declarations;
    const node = items[0];
    const first = node?.kind === "comprehension" ? node.clauses[0] : undefined;
    if (first?.kind !== "for" || first.source.kind !== "reference" || first.source.selectors !== undefined) {
      return undefined;
    }

    const input = first.source;
    if (destinationFields?.has(input.name) === true) return undefined;

    const source = this.scopedReference(input, scope);
    if (source === undefined || node?.kind !== "comprehension") return undefined;

    const origin = present(this.findLexicalScope(scope, input.name, input.span));
    const declared = this.field(origin, input.name, input.span);
    if (declared.presence === "regular" && declared.references === undefined && this.fixedProjection(declared.value)) {
      return undefined;
    }

    const shape = expr.kind === "comprehensionList" ? "list" : "struct";
    if (items.length !== 1 || (expr.kind === "comprehensionList" && expr.rest !== undefined)) {
      fail("unsupported", "A deferred CUE comprehension must supply the whole destination", expr.span);
    }

    if (shape === "struct") {
      // A map from source keys has unique output labels regardless of source iteration order.
      const field = node.body.kind === "struct" ? node.body.declarations[0] : undefined;
      const key =
        field?.kind === "dynamicField" && field.label.kind === "interpolation"
          ? field.label.parts.filter((part) => part !== "")
          : [];
      const label = key[0];
      if (
        node.body.kind !== "struct" ||
        node.body.declarations.length !== 1 ||
        key.length !== 1 ||
        first.key === undefined ||
        first.key === "_" ||
        typeof label !== "object" ||
        label.kind !== "reference" ||
        label.name !== first.key ||
        label.selectors !== undefined ||
        node.clauses.slice(1).some((clause) => clause.kind !== "if")
      ) {
        fail("unsupported", "A deferred CUE map comprehension must generate one field per source key", expr.span);
      }

    }

    const imports = this.imports;
    checkNames(
      expr,
      (name, span, use) => {
        if (use === false) return this.visibleLet(scope, name, span) === undefined ? false : "let";

        if (destinationFields?.has(name) === true) {
          fail("unsupported", "A deferred CUE comprehension cannot read its destination fields", span);
        }

        const owner = this.findLexicalScope(scope, name, span);
        if (owner === undefined) return false;

        const binding = this.imports.get(span.file)?.get(name);
        const sourceUse = name === input.name && span.start === input.span.start && span.file === input.span.file;
        if (sourceUse || (owner === this.importScope && binding !== undefined && "standard" in binding)) return true;

        fail("unsupported", "A deferred CUE comprehension can only capture its iteration source", span);
      },
      this.budget,
    );

    this.deferred = true;
    this.referencedScopes.add(source.scope);
    references.push({
      operation: "comprehension",
      span: expr.span,
      plan: {
        shape,
        steps: [
          {
            sources: [source],
            expand(inputs, closure, destination, budget) {
              const value = present(inputs[0]);
              const closed = closure !== "open";
              const replay = new Analyzer(
                [],
                expr.span,
                imports,
                new AnalysisContext(budget, destination !== undefined),
              );
              const atom = value.branches[0];
              const iterationValue =
                atom?.kind === "struct" && value.branches.length === 1
                  ? choice({ ...atom, authoredFieldOrder: true })
                  : value;
              const locals = new Map([[input.name, () => iterationValue]]);
              const receiver = { ...fieldScope([], closed, replay.root), locals };
              const result = replay.expr(expr, closed, receiver);
              if (
                (destination !== undefined || closure === "deferred") &&
                !replay.plainComprehensionDestination(result, 0)
              ) {
                fail(
                  "unsupported",
                  "A generated CUE shape needs branch-local evaluation before sharing closure",
                  expr.span,
                );
              }

              let combined = result;
              if (destination !== undefined) {
                if (
                  isFinalValidationBudget(budget) &&
                  destination.branches.some((branch) => branch.kind === "struct" && branch.labelRules !== undefined) &&
                  replay.containsStruct(result, true)
                ) {
                  fail(
                    "unsupported",
                    "CUE JSON Final needs shared closure for an explicitly closed selective comprehension",
                    expr.span,
                  );
                }

                combined = replay.meetComprehensionDestination(destination, result);
              }

              return closure === "apply" ? replay.close(combined, 0) : combined;
            },
          },
        ],
      },
    });

    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private meetComprehensionDestination(left: Choice, right: Choice, shareClosure = false): Choice {
    const retain = this.budget.retainScalarDefaultGroups;
    this.budget.retainScalarDefaultGroups = true;
    try {
      return this.meet(left, right, false, 0, shareClosure);
    } finally {
      this.budget.retainScalarDefaultGroups = retain;
    }
  }

  private fieldListSlice(
    expr: Expr,
    scope: Scope,
    references: FieldReference[],
    explicitList: boolean,
  ): Choice | undefined {
    if (expr.kind !== "reference" || scope.parent === undefined) return undefined;

    const slice = expr.selectors?.at(-1);
    if (slice === undefined || !("kind" in slice)) return undefined;

    const prefix = expr.selectors?.slice(0, -1) ?? [];
    const origin = this.findLexicalScope(scope, expr.name, expr.span);
    if (origin === undefined || isScopedName(expr.name) || this.visibleLet(origin, expr.name, expr.span) !== undefined) return undefined;

    const receiver = prefix.length === 0
      ? { kind: "reference" as const, name: expr.name, span: expr.span }
      : { ...expr, selectors: prefix };
    const indexed = this.indexedReference(receiver, scope);
    const source = indexed !== undefined && !("kind" in indexed) ? indexed : this.scopedReference(indexed ?? receiver, scope);
    if (source === undefined) return undefined;

    const start = slice.start === undefined ? 0 : this.liveSliceBound(slice.start, scope);
    const end = slice.end === undefined ? undefined : this.liveSliceBound(slice.end, scope);
    if (start === undefined || (slice.end !== undefined && end === undefined)) return undefined;

    if (typeof start === "number" && typeof end !== "object" && this.deferredOperand(receiver, scope, { structural: true }) === undefined) {
      return undefined;
    }

    this.registerArithmeticScopes([source]);
    this.deferred = true;
    references.push({ operation: "listSlice", span: expr.span, plan: { source, start, end, explicitList } });
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private liveSliceBound(expr: Expr, scope: Scope): number | IndexKey | undefined {
    const candidate = this.liveLetExpression(expr, scope) ?? expr;
    const read = this.deferredOperand(candidate, scope);
    if (read !== undefined && read.operation === undefined) {
      this.registerArithmeticScopes([read]);
      return read;
    }

    if (candidate.kind === "arithmetic" || candidate.kind === "integerArithmetic" || candidate.kind === "sign" ||
      (candidate.kind === "builtin" && candidate.name === "len")) {
      const arithmetic = this.arithmeticPlan(candidate, scope, (part) => this.deferredOperand(part, scope));
      if (arithmetic !== undefined && arithmetic.reads.length > 0) {
        this.registerArithmeticScopes(arithmetic.reads);
        return { plan: arithmetic.plan, span: expr.span };
      }
    }

    const value = this.literalOperand(candidate, scope, "index");
    if (value?.type === "float") fail("unsupported", "Floating-point CUE slice bounds are unsupported", expr.span);

    return this.nonnegativeInteger(value);
  }

  private fieldJsonMarshal(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (expr.kind !== "call" || scope.parent === undefined || expr.arguments.length !== 1) return undefined;

    const name = this.standardMember(expr.callee, scope, "encoding/json");
    if (name !== "Marshal" && name !== "MarshalStream") return undefined;

    const argument = present(expr.arguments[0]);
    const operand = this.deferredOperand(this.liveLetExpression(argument, scope) ?? argument, scope, { structural: true });
    if (operand === undefined || operand.operation !== undefined) return undefined;

    this.registerArithmeticScopes([operand]);
    this.deferred = true;
    references.push({ operation: "jsonMarshal", span: expr.span, plan: { operand, stream: name === "MarshalStream" } });
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private fieldStringList(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (scope.parent === undefined) return undefined;

    const plan = this.liveStringListPlan(expr, scope);
    if (plan === undefined) return undefined;

    this.deferred = true;
    references.push({ operation: "stringList", span: expr.span, plan });
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private liveStringListPlan(expr: Expr, scope: Scope): StringListReference["plan"] | undefined {
    if (expr.kind !== "call") return undefined;

    const name = this.standardMember(expr.callee, scope, "strings");
    if (!isStringListFunction(name) || expr.arguments.length !== (name === "Split" ? 2 : 1)) return undefined;

    const reads = expr.arguments.map((argument) => this.scalarCallRead(argument, scope, 0));
    if (reads.every((read) => read === undefined)) return undefined;

    return { name, arguments: expr.arguments.map((argument, index) =>
      reads[index] ?? this.fixedCallArgument(argument, scope),
    ) };
  }

  private fixedCallArgument(expr: Expr, scope: Scope, kind: CallArgumentKind = "string"): ScalarCallArgument {
    const value = this.operandValue(expr, scope, true);
    if (value.branches.length === 0) return undefined;

    const atom = builtinOperand(value, this.budget, expr.span);
    return atom === undefined ? unresolvedCallArgument : classifyCallArgument(kind, atom);
  }

  private fieldStringJoin(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (expr.kind !== "call" || scope.parent === undefined || expr.arguments.length !== 2 ||
      this.standardMember(expr.callee, scope, "strings") !== "Join") {
      return undefined;
    }

    const first = present(expr.arguments[0]);
    const inputExpr = this.liveLetExpression(first, scope) ?? first;
    const separatorExpr = present(expr.arguments[1]);
    const separator = this.scalarCallRead(separatorExpr, scope, 0);
    const input = this.liveStringJoinInput(inputExpr, scope);
    if (input === undefined && separator === undefined) return undefined;

    this.deferred = true;
    references.push({
      operation: "stringJoin",
      span: expr.span,
      plan: {
        input: input ?? { kind: "fixed", value: this.operandValue(inputExpr, scope, true) },
        separator: separator ?? this.fixedCallArgument(separatorExpr, scope),
      },
    });
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private liveStringJoinInput(expr: Expr, scope: Scope): StringJoinInput | undefined {
    const source = this.deferredOperand(expr, scope, { structural: true });
    if (source !== undefined && source.operation === undefined) {
      this.registerArithmeticScopes([source]);
      return { kind: "field", source };
    }

    const call = this.liveStringListPlan(expr, scope);
    if (call !== undefined) return { kind: "call", plan: call };

    if (expr.kind !== "list" || expr.rest !== undefined) return undefined;

    const reads = expr.prefix.map((item) => this.scalarCallRead(item, scope, 0));
    if (reads.every((read) => read === undefined)) return undefined;

    return { kind: "list", items: expr.prefix.map((item, index) => reads[index] ?? this.fixedCallArgument(item, scope)) };
  }

  private fieldJsonDecode(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (expr.kind !== "call" || scope.parent === undefined || expr.arguments.length !== 1) return undefined;

    const name = this.standardMember(expr.callee, scope, "encoding/json");
    if (name !== "Unmarshal" && name !== "UnmarshalStream") return undefined;

    const argument = this.scalarCallRead(present(expr.arguments[0]), scope, 0);
    if (argument === undefined) return undefined;

    this.deferred = true;
    references.push({ operation: "jsonDecode", span: expr.span, plan: { argument, stream: name === "UnmarshalStream" } });
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private fieldScalarCall(expr: Expr, scope: Scope, owner: Binding, references: FieldReference[]): Choice | undefined {
    if (expr.kind !== "call" || scope.parent === undefined) return undefined;

    const call = this.scalarFunction(expr, scope);
    if (call === undefined) return undefined;

    const validator = expr.arguments.length === 1 ? call.test : undefined;
    if (validator === undefined && expr.arguments.length !== call.parameters.length) return undefined;

    const offset = validator === undefined ? 0 : 1;
    const reads = expr.arguments.map((argument) => this.scalarCallRead(argument, scope, 0));
    const live = reads.some((read) => read !== undefined);
    if (!live && validator === undefined) return undefined;

    let fixedArgument: Atom | undefined;
    const args = expr.arguments.map((argument, index) => {
      const read = reads[index];
      if (read !== undefined) return read;

      const value = this.operandValue(argument, scope, true);
      if (value.branches.length === 0) return undefined;

      const atom = builtinOperand(value, this.budget, argument.span);
      if (!live) fixedArgument = atom;

      return atom === undefined ? unresolvedCallArgument : classifyCallArgument(present(call.parameters[index + offset]), atom);
    });
    let fixed: Choice | undefined;
    if (!live && typeof args[0] !== "symbol") {
      fixed = callStrings(call.name, [fixedArgument], expr.span, this.budget);
      if (fixed.branches.length === 0 || !this.hasLocalFieldOperand(owner, scope)) return fixed;
    }

    if (fixed === undefined) this.deferred = true;

    references.push({
      operation: "scalarCall",
      plan: fixed === undefined
        ? { call, arguments: args, ...(validator === undefined ? {} : { validator }) }
        : { validator: present(validator), fixed, arguments: [] },
      span: expr.span,
    });

    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private scalarCallRead(expr: Expr, scope: Scope, depth: number): OperandReference | NestedScalarCall | ArithmeticExpression | undefined {
    this.budget.consume(expr.span);
    if (depth >= limits.depth) fail("limit", "CUE scalar call nesting limit exceeded", expr.span);

    const candidate = this.liveLetExpression(expr, scope) ?? expr;
    const source = this.deferredOperand(candidate, scope);
    if (source !== undefined) {
      this.registerArithmeticScopes([source]);
      return source;
    }

    if (candidate.kind === "arithmetic" || candidate.kind === "integerArithmetic" || candidate.kind === "sign") {
      const arithmetic = this.arithmeticPlan(candidate, scope, (node) => this.deferredOperand(node, scope),
        (node, level) => this.arithmeticCallOperand(node, scope, level), depth + 1,
      );
      if (arithmetic !== undefined && (arithmetic.reads.length > 0 || arithmetic.plan.some((step) => step.kind === "call"))) {
        this.registerArithmeticScopes(arithmetic.reads);
        return { kind: "arithmetic", steps: arithmetic.plan, span: candidate.span };
      }

      return undefined;
    }

    if (candidate.kind !== "call") return undefined;

    const call = this.scalarFunction(candidate, scope);
    if (call === undefined || candidate.arguments.length !== call.parameters.length) return undefined;

    const reads = candidate.arguments.map((argument) => this.scalarCallRead(argument, scope, depth + 1));
    if (reads.every((read) => read === undefined)) return undefined;

    const args = candidate.arguments.map((argument, index): ScalarCallArgument => {
      const read = reads[index];
      if (read !== undefined) return read;

      const value = this.operandValue(argument, scope, true);
      if (value.branches.length === 0) return undefined;

      const atom = builtinOperand(value, this.budget, argument.span);
      return atom === undefined ? unresolvedCallArgument : classifyCallArgument(present(call.parameters[index]), atom);
    });
    return { kind: "call", call, arguments: args, span: candidate.span };
  }

  private hasLocalFieldOperand(owner: Binding, scope: Scope): boolean {
    for (const declaration of owner) {
      if (declaration.kind !== "field") continue;

      const dependency = { local: false };
      const value = this.liveLetExpression(declaration.value, scope) ?? declaration.value;
      checkNames(value, (name, span) => {
        const origin = this.findLexicalScope(scope, name, span);
        dependency.local ||= origin !== undefined && origin !== this.root && origin !== this.importScope;

        return origin !== undefined;
      }, this.budget);
      if (dependency.local) return true;
    }

    return false;
  }

  private lengthSource(expr: Expr, scope: Scope): LengthReference | undefined {
    if (
      expr.kind !== "builtin" ||
      expr.name !== "len" ||
      expr.arguments.length !== 1 ||
      scope.parent === undefined ||
      this.builtinShadowed(expr, scope)
    ) {
      return undefined;
    }

    const original = present(expr.arguments[0]);
    const operand = this.liveLetExpression(original, scope) ?? original;
    if (operand.kind !== "reference") return undefined;

    const binding = this.findLexicalScope(scope, operand.name, operand.span)?.labelBinding;
    if (binding?.name === operand.name) fail("unsupported", "A CUE len() call on a label binding is unsupported", operand.span);

    const sibling = operand.selectors === undefined ? this.sibling(operand, scope) : undefined;
    const indexed = this.indexedReference(operand, scope);
    const source = indexed && !("kind" in indexed)
      ? indexed
      : sibling ?? this.scopedReference(indexed ?? operand, scope, false);

    return source && { ...source, operation: "length", span: expr.span };
  }

  private fieldLength(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    const source = this.lengthSource(expr, scope);
    if (!source) return undefined;

    if (source.scope === undefined) {
      const known = this.field(scope, source.name, source.span);
      if (known.presence === "regular" && known.references === undefined) {
        const binding = builtinOperand(known.value, this.budget, expr.span);
        if (
          known.value.branches.length === 0 ||
          (known.value.branches.length === 1 && fixedLength(binding, expr.span, this.budget))
        ) {
          return builtinLength(binding, expr.span, this.budget);
        }
      }
    }

    if (source.scope !== undefined) this.referencedScopes.add(source.scope);

    this.deferred = true;
    references.push(source);
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private fieldAlias(
    expr: Expr,
    scope: Scope,
    references: FieldReference[],
    allowPackageReceiver = false,
    allowDefinitionAlias = false,
  ): Choice | undefined {
    if (expr.kind !== "reference" || scope.parent === undefined) return undefined;

    const readsHidden = isHiddenName(expr.name) ||
      expr.selectors?.some((selector) => "name" in selector && selector.definition === true && isHiddenName(selector.name)) === true;
    const privateAlias = readsHidden ? this.scopedReference(expr, scope, true, undefined, "hidden") : undefined;
    if (privateAlias?.hidden !== undefined) {
      if (this.fixedHiddenAlias(expr, scope)) {
        return this.reference(expr, scope);
      }

      this.deferred = true;
      this.referencedScopes.add(privateAlias.scope);
      references.push(privateAlias);
      return choice({ kind: "scalar", type: "any", sources: [expr.span] });
    }

    const readsDefinition = isDefinitionName(expr.name) ||
      expr.selectors?.some((selector) => "name" in selector && selector.definition === true) === true;
    const bareDefinition = expr.selectors === undefined && isDefinitionName(expr.name)
      ? this.findLexicalScope(scope, expr.name, expr.span)?.definitionGroups.get(expr.name)
      : undefined;
    const recursive = bareDefinition !== undefined &&
      (this.active.has(bareDefinition) || this.recursiveDefinitions?.has(bareDefinition) === true);
    const schemaAlias = !readsHidden && readsDefinition && !recursive && (allowDefinitionAlias || expr.selectors !== undefined)
      ? this.scopedReference(expr, scope, true, undefined, "public")
      : undefined;
    if (schemaAlias?.definitionSteps !== undefined) {
      const placeholder = choice({ kind: "scalar", type: "any", sources: [expr.span] });
      const candidate = this.reference(expr, scope, false, { presence: "regular", value: placeholder }, false, false);
      if (candidate === placeholder
        ? this.scalarDefinitionPath(schemaAlias, scope)
        : this.nonLiveScalar(candidate)) {
        this.deferred = true;
        this.referencedScopes.add(schemaAlias.scope);
        references.push(schemaAlias);
        return placeholder;
      }
    }

    const packageReceiver =
      expr.selectors !== undefined && this.findLexicalScope(scope, expr.name, expr.span) === this.root;
    if (packageReceiver && !allowPackageReceiver) return undefined;

    const indexed = this.fieldIndexedAlias(expr, scope, references, allowPackageReceiver);
    if (indexed !== undefined) return indexed;

    const target = this.sibling(expr, scope);
    if (target) {
      const group = scope.groups.get(target.name);
      if (
        group &&
        expr.selectors === undefined &&
        this.active.has(group) &&
        this.scalarCycleReferences.get(scope)?.has(expr) !== true
      ) {
        this.markScalarCycle(scope, target.name);
      }

      const known =
        group && this.scalarCycleReferences.get(scope)?.has(expr) !== true
          ? this.field(scope, target.name, target.span)
          : undefined;
      const scalarCycle = this.scalarCycleReferences.get(scope)?.has(expr) === true;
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
      if (scalarCycle) {
        references.push({ ...target, scalarCycle: true });
      } else {
        references.push(packageReceiver ? { ...target, packageReceiver: true } : target);
      }

      return choice({ kind: "scalar", type: "any", sources: [expr.span] });
    }

    const scoped = this.scopedReference(expr, scope);
    if (scoped === undefined) return undefined;

    const late: FieldValue = {
      presence: "regular",
      value: choice({ kind: "scalar", type: "any", sources: [expr.span] }),
      references: [scoped],
    };
    const value = this.reference(expr, scope, false, late, true);
    if (value === late.value) {
      this.deferred = true;
      this.referencedScopes.add(scoped.scope);
      references.push(packageReceiver ? { ...scoped, packageReceiver: true } : scoped);
    }

    return value;
  }

  private fixedHiddenAlias(expr: Reference, scope: Scope): boolean {
    const origin = this.lexicalScope(scope, expr.name, expr.span);
    if (origin.hiddenConstraints?.has(expr.name) === true) return false;

    if (expr.selectors === undefined) {
      if (isDefinitionName(expr.name)) return true;

      const value = this.definition(origin, expr.name, expr.span);
      const atom = value.branches[0];
      return value.branches.length === 1 && atom?.kind === "scalar" && "literal" in atom;
    }

    const group = isHiddenName(expr.name) ? origin.definitionGroups.get(expr.name) : origin.groups.get(expr.name);
    const declaration = group?.length === 1 ? group[0] : undefined;
    if (declaration?.kind === "field" && declaration.presence !== "regular") return false;

    let value = declaration?.value;
    for (const selector of expr.selectors) {
      this.budget.consume(selector.span);
      const label = "name" in selector ? selector : undefined;
      const index = "index" in selector && selector.index.kind === "literal" ? selector.index.value : undefined;
      if (value?.kind === "list" && typeof index === "number" && Number.isSafeInteger(index)) {
        value = value.prefix[index];
        continue;
      }

      const name = label?.name ?? (typeof index === "string" ? index : undefined);
      if (value?.kind !== "struct" || name === undefined) return false;

      this.budget.consume(selector.span, value.declarations.length);
      const matches = value.declarations.filter((decl): decl is DefDecl | FieldDecl =>
        label?.definition === true
          ? decl.kind === "definition" && decl.name === name && decl.hiddenPresence === undefined
          : decl.kind === "field" && decl.name === name && decl.presence === "regular",
      );
      value = matches.length === 1 ? present(matches[0]).value : undefined;
    }

    return value?.kind === "literal";
  }

  private markScalarCycle(scope: Scope, first: string): void {
    const seen = new Set<string>();
    const aliases: Reference[] = [];
    let anchored = false;
    let name = first;
    while (!seen.has(name)) {
      const group = scope.groups.get(name);
      if (!group || seen.size >= limits.depth) return;

      seen.add(name);
      let target: string | undefined;
      for (const field of group) {
        this.budget.consume(field.span);
        if (field.presence !== "regular") return;

        const terms = field.value.kind === "and" ? [...field.value.values] : [field.value];
        while (terms.length > 0) {
          const term = present(terms.pop());
          this.budget.consume(term.span);
          if (term.kind === "primitive" && term.type === "_") continue;

          if (term.kind === "and") {
            terms.push(...term.values);
          } else if (term.kind === "reference" && term.selectors === undefined && scope.names.has(term.name)) {
            if (target !== undefined && term.name !== target) return;

            target = term.name;
            aliases.push(term);
          } else if (this.scalarCycleConstraint(term, scope)) {
            anchored = true;
          } else {
            return;
          }
        }
      }

      if (target === undefined) return;

      name = target;
    }

    if (name !== first || !anchored) return;

    const references = this.scalarCycleReferences.get(scope) ?? new WeakSet<Reference>();
    for (const alias of aliases) references.add(alias);
    this.scalarCycleReferences.set(scope, references);
  }

  private scalarCycleConstraint(expr: Expr, scope: Scope): boolean {
    this.budget.consume(expr.span);
    if (expr.kind === "literal" || expr.kind === "bottom") return true;

    if (expr.kind === "primitive") return expr.type !== "_";

    if (expr.kind === "sign") return expr.value.kind === "literal" && isNumeric(expr.value.value);

    if (expr.kind === "bound") {
      return (
        isNumeric(expr.value) ||
        (expr.value.kind === "literal" &&
          (isNumeric(expr.value.value) || typeof expr.value.value === "string")) ||
        (expr.value.kind === "sign" && this.scalarCycleConstraint(expr.value, scope))
      );
    }

    if (expr.kind === "regex") return typeof expr.pattern === "string";

    if (expr.kind === "or") {
      return expr.values.every((term) => {
        const member = term.kind === "default" ? term.value : term;
        return member.kind !== "or" && this.scalarCycleConstraint(member, scope);
      });
    }

    if (expr.kind !== "reference" || !isDefinitionName(expr.name) || expr.selectors !== undefined) return false;

    const value = this.reference(expr, scope, false);
    this.budget.consume(expr.span, value.branches.length);

    return value.branches.every(
      (atom) => atom.kind === "scalar" && atom.type !== "any" && atom.labelTerms === undefined,
    );
  }

  private fieldIndexedAlias(
    expr: Reference,
    scope: Scope,
    references: FieldReference[],
    allowPackageReceiver: boolean,
  ): Choice | undefined {
    const indexed = this.indexedReference(expr, scope);
    if (indexed === undefined) return undefined;

    if ("kind" in indexed) return this.fieldAlias(indexed, scope, references, allowPackageReceiver);

    this.deferred = true;
    references.push(indexed);
    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private indexedReference(expr: Reference, scope: Scope, retainInvalidKey = false): Reference | AliasReference | undefined {
    const indexes = new Map<IndexSelector, IndexedStep>();
    const reads: OperandReference[] = [];
    for (const selector of expr.selectors ?? []) {
      if (!("index" in selector)) continue;

      const operand = selector.index;
      if (operand.kind === "reference") {
        const key = this.deferredOperand(operand, scope);
        if (key !== undefined) {
          indexes.set(selector, key);
          reads.push(key);
          continue;
        }
      } else if (
        operand.kind === "arithmetic" || operand.kind === "integerArithmetic" || operand.kind === "sign" ||
        (operand.kind === "builtin" && operand.name === "len")
      ) {
        const arithmetic = this.arithmeticPlan(operand, scope, (node) => this.deferredOperand(node, scope));
        if (arithmetic && arithmetic.reads.length > 0) {
          indexes.set(selector, { plan: arithmetic.plan, span: operand.span });
          reads.push(...arithmetic.reads);
          continue;
        }
      } else {
        continue;
      }

      const resolved = this.resolveSelector(selector, scope);
      if (!("key" in resolved) || resolved.key === undefined) {
        // A reducer in Final may still defer a wrong key if its receiver is unresolved.
        const key = retainInvalidKey && operand.kind === "reference" ? this.scopedReference(operand, scope, false) : undefined;
        if (key === undefined) return undefined;

        indexes.set(selector, key);
        reads.push(key);
        continue;
      }

      indexes.set(selector, resolved.key);
    }

    if (indexes.size === 0) return undefined;

    if (reads.length === 0) {
      const selectors = expr.selectors?.map((part): Selector => {
        const key = "index" in part ? indexes.get(part) : undefined;
        if (typeof key !== "string" && typeof key !== "number") return part;

        return { span: part.span, index: { kind: "literal", value: key, span: part.span } };
      });
      if (!selectors) return undefined;

      return { ...expr, selectors };
    }

    const source = this.scopedReference(expr, scope, false, indexes);
    if (source === undefined) return undefined;

    this.referencedScopes.add(source.scope);
    this.registerArithmeticScopes(reads);
    return source;
  }

  private deferredOperand(
    expr: Expr,
    scope: Scope,
    options: {
      readonly structural?: boolean;
      readonly definitions?: true;
      readonly interpolation?: {
        readonly resolved?: (value: Choice) => void;
        readonly preserveSpelling?: (source: OperandReference, text: string) => void;
        readonly derivedSpelling: () => void;
      };
    } = {},
  ): OperandReference | undefined {
    const { definitions, interpolation, structural = false } = options;
    if (expr.kind === "builtin") {
      const source = this.lengthSource(expr, scope);
      const original = expr.arguments[0];
      if (!source || original?.kind !== "reference") return undefined;

      const argument = this.liveLetExpression(original, scope) ?? original;
      if (argument.kind !== "reference") return undefined;

      if (source.indexPath !== undefined) return source;

      // Check whether the source resolves without measuring its length twice.
      try {
        const value = this.builtinArgument("len", argument, scope, expr.span);
        this.staticLengthArguments ??= new Map();
        this.staticLengthArguments.set(expr, { scope, value });
        return undefined;
      } catch (error) {
        if (!(error instanceof CueError)) throw error;

        const { code, sources } = error.diagnostic;
        const at = sources[0];
        if (
          (code !== "unsupported" && code !== "reference") ||
          (at !== expr.span && at !== argument.span && argument.selectors?.some(({ span }) => span === at) !== true)
        ) {
          throw error;
        }

        return source;
      }
    }

    const initializer = this.liveLetExpression(expr, scope);
    if (initializer?.kind === "reference") expr = initializer;

    if (expr.kind !== "reference") return undefined;

    if (definitions === true) {
      const definition = this.definitionOperand(expr, scope);
      if (definition !== undefined) return definition;
    }

    const indexed = this.indexedReference(expr, scope);
    if (indexed && !("kind" in indexed)) return indexed;

    const operand = indexed ?? expr;
    const direct = operand.selectors === undefined && scope.names.has(expr.name);
    const source: AliasReference | undefined = direct
      ? { name: expr.name, span: expr.span }
      : this.scopedReference(operand, scope, false);
    if (source === undefined) return undefined;

    const placeholder = choice({ kind: "scalar", type: "any", sources: [expr.span] });
    const selected = this.reference(operand, scope, false, { presence: "regular", value: placeholder }, structural);

    if (selected === placeholder) return source;

    const atom = selected.branches[0];
    if (interpolation && atom?.kind === "scalar" && atom.type === "float" && typeof atom.numberText === "string") {
      const listIndex = source.selectors?.some((key) => typeof key === "number") === true;
      if (atom.derivedNumberSpelling !== true && !listIndex) {
        interpolation.preserveSpelling?.(source, atom.numberText);
        return source;
      }

      interpolation.derivedSpelling();
    }

    interpolation?.resolved?.(selected);
    return undefined;
  }

  private fieldPredicate(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (
      scope.parent === undefined ||
      (expr.kind !== "comparison" && expr.kind !== "not" && expr.kind !== "logicalAnd" && expr.kind !== "logicalOr")
    ) {
      return undefined;
    }

    const sources = new Map<Expr, OperandReference>();
    const calls = new Map<Expr, NestedScalarCall>();
    const liveNodes = new Set<Expr>();
    const initializers = new Map<Expr, Expr>();
    const detect = (node: Expr, depth: number, comparisonOperand = false, structural = false): boolean => {
      this.budget.consume(node.span);
      if (depth > limits.depth) fail("limit", "CUE predicate nesting limit exceeded", node.span);

      let live = false;
      const initializer = this.liveLetExpression(node, scope);
      if (initializer && initializer.kind !== "reference") {
        initializers.set(node, initializer);
        live = detect(initializer, depth + 1, comparisonOperand, structural);
      } else if (!comparisonOperand && node.kind === "comparison") {
        const equality = node.terms.every((term) => equalityOperator(term.op));
        live = detect(node.first, depth + 1, true, equality);
        for (const { value } of node.terms) live = detect(value, depth + 1, true, equality) || live;
      } else if (!comparisonOperand && node.kind === "not") {
        live = detect(node.value, depth + 1);
      } else if (!comparisonOperand && (node.kind === "logicalAnd" || node.kind === "logicalOr")) {
        for (const value of node.values) live = detect(value, depth + 1) || live;
      } else if (comparisonOperand && node.kind === "sign") {
        live = detect(node.value, depth + 1, true);
      } else if (comparisonOperand && node.kind === "integerArithmetic") {
        live = detect(node.left, depth + 1, true);
        live = detect(node.right, depth + 1, true) || live;
      } else if (comparisonOperand && node.kind === "arithmetic") {
        live = detect(node.first, depth + 1, true);
        for (const { value } of node.terms) live = detect(value, depth + 1, true) || live;
      } else if (node.kind === "call") {
        const call = this.arithmeticCallOperand(node, scope, depth);
        if (call !== undefined) {
          calls.set(node, call);
          live = true;
        }
      } else {
        const source = this.deferredOperand(node, scope, { structural, definitions: true });
        if (source !== undefined) {
          sources.set(node, source);
          live = true;
        }
      }

      if (live) liveNodes.add(node);

      return live;
    };
    if (!detect(expr, 0)) return undefined;

    const operand = (original: Expr, comparison: boolean, structural = false): ComparisonOperand => {
      const node = initializers.get(original) ?? original;
      const source = sources.get(node);
      if (source !== undefined) {
        if (source.scope !== undefined) this.referencedScopes.add(source.scope);

        return source;
      }

      const call = calls.get(node);
      if (call !== undefined) return call;

      if (comparison && liveNodes.has(node)) {
        const arithmetic = this.arithmeticPlan(node, scope, (value) => sources.get(value), (value) => calls.get(value));
        if (!arithmetic) fail("unsupported", "A deferred CUE comparison needs valid arithmetic", node.span);

        this.registerArithmeticScopes(arithmetic.reads);

        return { kind: "arithmetic", steps: arithmetic.plan, span: node.span };
      }

      const literal = concreteOperand(this.operandValue(node, scope), this.budget, node.span);
      if (literal?.kind === "scalar" && literal.labelTerms === undefined) return literal.literal;

      if (structural && literal !== undefined && literal.kind !== "scalar") return literal;

      if (comparison) fail("unsupported", "A deferred CUE comparison needs a concrete compatible operand", node.span);

      // An already concrete composite is non-boolean but can be ignored by a logical operator.
      return literal === undefined ? undefined : null;
    };

    const lower = (original: Expr): PredicatePlan => {
      const node = initializers.get(original) ?? original;
      const { span } = node;
      if (liveNodes.has(node)) {
        if (node.kind === "not") return { kind: node.kind, value: lower(node.value), span };

        if (node.kind === "logicalAnd" || node.kind === "logicalOr") {
          return { kind: node.kind, values: node.values.map(lower), span };
        }

        if (node.kind === "comparison") {
          const structural = node.terms.every((term) => equalityOperator(term.op));
          const first = operand(node.first, true, structural);
          const terms = node.terms.map(({ op, span: termSpan, value }): ComparisonTermPlan => {
            const right = operand(value, true, structural);
            if (matchOperator(op) && (typeof right === "string" || right instanceof CueBytes)) {
              try {
                return regexComparison(op, right, termSpan, this.budget);
              } catch (error) {
                if (!(error instanceof CueError) || (error.diagnostic.code !== "unsupported" && error.diagnostic.code !== "type")) {
                  throw error;
                }

                // CUE can leave the match incomplete until its subject is supplied.
              }
            }

            return { op, right, span: termSpan };
          });

          return {
            kind: "comparison",
            comparison: { first, terms, ...(structural ? { structuralEquality: true } : {}) },
            span,
          };
        }
      }

      return { kind: "operand", value: operand(node, false), span };
    };

    this.deferred = true;
    references.push({
      operation: "predicate", span: expr.span, plan: lower(expr),
      ...(calls.size === 0 ? {} : { hasScalarCalls: true as const }),
    });

    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private fieldRegex(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (scope.parent === undefined || expr.kind !== "regex" || typeof expr.pattern === "string") return undefined;

    const arithmetic = this.arithmeticPlan(expr.pattern, scope, (node) => this.deferredOperand(node, scope, { definitions: true }));
    if (!arithmetic || arithmetic.reads.length === 0) return undefined;

    this.registerArithmeticScopes(arithmetic.reads);
    this.deferred = true;
    references.push({
      operation: "arithmetic",
      plan: arithmetic.plan,
      bound: expr.negated === true ? "!~" : "=~",
      span: expr.span,
    });

    return choice({ kind: "scalar", type: "any", sources: [expr.span] });
  }

  private fieldArithmetic(
    expr: Expr,
    scope: Scope,
    references: FieldReference[],
    order?: { readonly op: Bound; readonly span: Span },
  ): Choice | undefined {
    if (
      scope.parent === undefined ||
      (expr.kind !== "arithmetic" &&
        expr.kind !== "integerArithmetic" &&
        expr.kind !== "sign" &&
        !(order !== undefined && ((expr.kind === "builtin" && expr.name === "len") || expr.kind === "call")))
    ) {
      return undefined;
    }

    const arithmetic = this.arithmeticPlan(expr, scope, (node) => this.deferredOperand(node, scope, { definitions: true }),
      (node, depth) => this.arithmeticCallOperand(node, scope, depth),
    );
    if (!arithmetic) return undefined;

    const { plan, reads } = arithmetic;
    if (reads.length === 0 && !plan.some((step) => step.kind === "call")) {
      const staticResult = runArithmetic(
        plan,
        () => fail("reference", "Unexpected CUE arithmetic source", expr.span),
        this.budget,
      );
      if (typeof staticResult === "object" && "input" in staticResult) return undefined;

      if (staticResult === undefined) return { branches: [], sources: [order?.span ?? expr.span] };

      if (order === undefined) return choice(arithmeticResult(staticResult, expr.span));

      const literal = typeof staticResult === "string" || staticResult instanceof CueBytes ? staticResult : authoredNumber(staticResult);
      return choice(bound(order.op, literal, order.span));
    }

    this.registerArithmeticScopes(reads);
    this.deferred = true;
    const span = order?.span ?? expr.span;
    references.push({ operation: "arithmetic", plan, span, ...(order === undefined ? {} : { bound: order.op }) });

    return choice({ kind: "scalar", type: "any", sources: [span] });
  }

  private arithmeticCallOperand(node: Expr, scope: Scope, depth: number): NestedScalarCall | undefined {
    if (node.kind !== "call") return undefined;

    const candidate = this.scalarCallRead(node, scope, depth);
    return isNestedScalarCall(candidate) ? candidate : undefined;
  }

  private registerArithmeticScopes(reads: readonly OperandReference[]): void {
    for (const read of reads) {
      if (read.scope !== undefined) this.referencedScopes.add(read.scope);
    }
  }

  private arithmeticPlan(
    expr: Expr,
    scope: Scope,
    read: (node: Expr) => OperandReference | undefined,
    readCall?: (node: Expr, depth: number) => NestedScalarCall | undefined,
    depth = 0,
  ): { plan: ArithmeticStep[]; reads: OperandReference[] } | undefined {
    const plan: ArithmeticStep[] = [];
    const reads: OperandReference[] = [];
    const append = (node: Expr, depth: number): boolean => {
      this.budget.consume(node.span);
      if (depth > limits.depth) fail("limit", "CUE arithmetic nesting limit exceeded", node.span);

      const initializer = this.liveLetExpression(node, scope);
      if (initializer && initializer.kind !== "reference") return append(initializer, depth + 1);

      const { span } = node;
      if (node.kind === "sign") {
        if (!append(node.value, depth + 1)) return false;

        plan.push({ kind: "sign", op: node.op, span });
      } else if (node.kind === "integerArithmetic") {
        if (this.findLexicalScope(scope, node.op, span)) {
          fail("unsupported", `Cannot call a field that shadows the ${node.op} builtin`, span);
        }

        if (!append(node.left, depth + 1) || !append(node.right, depth + 1)) return false;

        plan.push({ kind: "binary", op: node.op, span });
      } else if (node.kind === "arithmetic") {
        if (!append(node.first, depth + 1)) return false;

        for (const term of node.terms) {
          if (!append(term.value, depth + 1)) return false;

          plan.push({ kind: "binary", op: term.op, span: term.span });
        }
      } else {
        const source = read(node);
        if (source !== undefined) {
          reads.push(source);
          plan.push({ kind: "read", reference: source, span });
          return true;
        }

        const call = readCall?.(node, depth);
        if (call !== undefined) {
          plan.push({ kind: "call", call, span });
          return true;
        }

        const literal = arithmeticOperand(this.literalOperand(node, scope, "arithmetic operand"));
        if (literal === undefined) return false;

        plan.push({ kind: "literal", value: literal, span });
      }

      return true;
    };

    return append(expr, depth) ? { plan, reads } : undefined;
  }

  private fieldBound(expr: Expr, scope: Scope, references: FieldReference[]): Choice | undefined {
    if (expr.kind !== "bound" || isNumeric(expr.value)) return undefined;

    const argument = this.liveLetExpression(expr.value, scope) ?? expr.value;
    if (argument.kind !== "reference") {
      return this.fieldArithmetic(argument, scope, references, expr);
    }

    const placeholder = choice({ kind: "scalar", type: "any", sources: [expr.span] });
    const definition = this.definitionOperand(argument, scope);
    if (definition !== undefined) {
      this.registerArithmeticScopes([definition]);
      this.deferred = true;
      references.push({
        operation: "arithmetic",
        bound: expr.op,
        span: expr.span,
        plan: [{ kind: "read", reference: definition, span: argument.span }],
      });
      return placeholder;
    }

    const indexed = this.indexedReference(argument, scope);
    if (indexed && !("kind" in indexed)) {
      this.deferred = true;
      references.push({ ...indexed, span: expr.span, operation: expr.op });
      return placeholder;
    }

    const operand = indexed ?? argument;
    const direct = operand.selectors === undefined && scope.names.has(operand.name) && !isScopedName(operand.name);
    const scoped = direct ? undefined : this.scopedReference(operand, scope, false);
    const packagePath =
      !direct &&
      !scoped &&
      !isScopedName(operand.name) &&
      operand.selectors !== undefined &&
      this.findLexicalScope(scope, operand.name, operand.span) === this.root;
    if (!direct && !scoped && !packagePath) return undefined;

    const late: FieldValue = { presence: "regular", value: placeholder };
    const staticPath = scoped?.selectors;
    const indexedOperand = staticPath !== undefined && operand.selectors?.some((selector) => "index" in selector);
    let value: Choice;
    try {
      value = this.reference(operand, scope, false, late);
    } catch (error) {
      if (!indexedOperand || !(error instanceof CueError) || error.diagnostic.code !== "incomplete") throw error;

      value = placeholder;
    }
    if (value === placeholder) {
      if (packagePath) {
        fail("unsupported", "A live package-qualified CUE bound requires its original package receiver", expr.span);
      }

      this.deferred = true;
      if (scoped) this.referencedScopes.add(scoped.scope);

      references.push({
        ...(scoped ?? { name: operand.name }),
        ...(indexedOperand ? { selectors: [], indexPath: staticPath } : {}),
        span: expr.span,
        operation: expr.op,
      });

      return placeholder;
    }

    const literal = value.branches[0];
    if (literal?.kind === "scalar" && (isNumeric(literal.literal) || typeof literal.literal === "string" || literal.literal instanceof CueBytes)) {
      return choice(bound(expr.op, literal.literal, expr.span));
    }

    return undefined;
  }

  private nonLiveScalar(value: Choice): boolean {
    this.budget.consume(present(value.sources[0]), value.branches.length);

    return value.branches.length > 0 &&
      value.branches.every((branch) => branch.kind === "scalar") &&
      !liveNestedDefinitions.has(value);
  }

  private definitionOperand(expr: Reference, scope: Scope): AliasReference | undefined {
    const last = expr.selectors?.at(-1);
    if (last === undefined ? !isDefinitionName(expr.name) : (!("name" in last) || last.definition !== true)) {
      return undefined;
    }

    const source = this.scopedReference(expr, scope, false, undefined, "public");
    return source !== undefined && this.scalarDefinitionPath(source, scope) ? source : undefined;
  }

  private scalarDefinitionPath(reference: AliasReference, destination: Scope): boolean {
    const { name, span, selectors = [], definitionSteps } = reference;
    if (definitionSteps?.at(-1) !== selectors.length) return false;

    let scope: Scope | undefined = destination;
    while (scope !== undefined && scope.token !== reference.scope) {
      this.budget.consume(span);
      scope = scope.parent;
    }

    const rootDefinition = definitionSteps[0] === 0;
    const group = rootDefinition ? scope?.definitionGroups.get(name) : scope?.groups.get(name);
    if (scope === undefined || group === undefined || this.active.has(group) ||
      (rootDefinition && this.recursiveDefinitions?.has(group) === true)) return false;

    const check = (field: FieldValue, index: number): boolean => {
      const { value } = field;
      this.budget.consume(span, 1 + value.branches.length);
      if (index >= limits.depth) fail("limit", "CUE definition path exceeds the nesting limit", span);

      if (field.references !== undefined || liveNestedDefinitions.has(value) || value.importClosure === "view") return false;

      if (index === selectors.length) return this.nonLiveScalar(value);

      const step = present(selectors[index]);
      const definition = definitionSteps.includes(index + 1);

      return value.branches.length > 0 && value.branches.every((atom) => {
        if (atom.kind === "struct" && typeof step === "string" && atom.conditionalGuards === undefined) {
          if (definition) {
            const member = atom.definitions?.get(step);
            return member !== undefined && check({ presence: "regular", value: member }, index + 1);
          }

          const member = atom.fields.get(step);
          return member !== undefined && check(member, index + 1);
        }

        if (atom.kind === "list" && typeof step === "number" && !definition) {
          const item = atom.prefix[step] ?? atom.rest;
          return item !== undefined && check({ presence: "regular", value: item }, index + 1);
        }

        return false;
      });
    };

    const initial = rootDefinition ? { presence: "regular" as const, value: this.definition(scope, name, span) }
      : this.field(scope, name, span);

    return check(initial, 0);
  }

  private scopedReference(
    expr: Reference,
    destination: Scope,
    allowPackageSelf = true,
    indexed?: ReadonlyMap<IndexSelector, IndexedStep>,
    definitions?: "hidden" | "public",
  ): (AliasReference & { readonly scope: symbol }) | undefined {
    const hiddenRoot = definitions === "hidden" && isHiddenName(expr.name);
    const publicRoot = definitions === "public" && isDefinitionName(expr.name) && !isHiddenName(expr.name);
    if (isScopedName(expr.name) && !hiddenRoot && !publicRoot) return undefined;

    const origin = this.findLexicalScope(destination, expr.name, expr.span);
    if (origin === undefined || (!allowPackageSelf && origin === this.root)) return undefined;

    const group = hiddenRoot || publicRoot ? origin.definitionGroups.get(expr.name) : origin.groups.get(expr.name);
    if (group === undefined) return undefined;

    // A self-qualified path follows the current instance of its authored declaration.
    let anchor = origin;
    const parts: (string | number)[] = [expr.name];
    for (let scope: Scope | undefined = destination; scope && scope !== origin; scope = scope.parent) {
      this.budget.consume(expr.span);
      if (!hiddenRoot && !publicRoot && scope.owner === group && expr.selectors !== undefined) {
        anchor = scope;
        parts.pop();
        break;
      }
    }

    // References to independent package values keep their original meaning.
    if (anchor === this.root) return undefined;

    let hidden = hiddenRoot ? { key: this.definitionKey(expr.name), index: 0 } : undefined;
    const definitionSteps = publicRoot ? [0] : [];
    const indexPath: IndexedStep[] = [];
    for (const selector of expr.selectors ?? []) {
      this.budget.consume(selector.span);
      let step: IndexedStep | undefined;
      if ("name" in selector && !selector.definition) {
        step = selector.name;
      } else if ("name" in selector && definitions === "hidden" && isHiddenName(selector.name) && hidden === undefined) {
        hidden = { key: this.definitionKey(selector.name), index: parts.length };
        step = selector.name;
      } else if ("name" in selector && definitions === "public" && !isHiddenName(selector.name)) {
        definitionSteps.push(parts.length);
        step = selector.name;
      } else if ("index" in selector) {
        step = indexed?.get(selector);
        if (step === undefined && selector.index.kind === "literal") {
          const { value, decimal } = selector.index;
          if (typeof value === "string" ||
            (typeof value === "number" && decimal !== true && Number.isSafeInteger(value) && value >= 0)
          ) {
            step = value;
          }
        }
      }

      if (step === undefined) return undefined;

      if (typeof step === "object" || indexPath.length > 0) indexPath.push(step);
      else parts.push(step);
    }

    const name = parts[0];

    return typeof name === "string"
      ? {
          name,
          span: expr.span,
          scope: anchor.token,
          selectors: parts.slice(1),
          ...(hidden === undefined ? {} : { hidden }),
          ...(definitionSteps.length === 0 ? {} : { definitionSteps }),
          ...(indexPath.length > 0 ? { indexPath } : {}),
        }
      : undefined;
  }

  private sibling(expr: Reference, scope: Scope): AliasReference | undefined {
    const { name, selectors, span } = expr;
    if (selectors === undefined) {
      return scope.names.has(name) ? { name, span } : undefined;
    }

    if (selectors.length !== 1 || scope.owner === undefined || isScopedName(name)) {
      return undefined;
    }

    const owner = this.lexicalScope(scope, name, span).groups.get(name);
    if (owner !== scope.owner) {
      return undefined;
    }

    const selector = present(selectors[0]);

    return "kind" in selector ? undefined : this.selectorField(this.resolveSelector(selector, scope));
  }

  private resolveSelector(selector: Selector, scope: Scope): ResolvedSelector {
    if ("name" in selector) {
      return selector;
    }

    if ("kind" in selector) {
      return this.resolveSlice(selector, scope);
    }

    const value = this.literalOperand(selector.index, scope, "index");
    const key = typeof value?.literal === "string" ? value.literal : this.nonnegativeInteger(value);

    return { key, span: selector.span };
  }

  private resolveSlice(selector: SliceSelector, scope: Scope): ResolvedSlice {
    const bound = (expression: Expr): number | undefined => {
      const value = this.literalOperand(expression, scope, "index");
      if (value?.type === "float") {
        fail("unsupported", "Floating-point CUE slice bounds are unsupported", expression.span);
      }

      return this.nonnegativeInteger(value);
    };
    const start = selector.start ? bound(selector.start) : 0;
    const end = selector.end && bound(selector.end);
    const valid = start !== undefined && (selector.end === undefined || end !== undefined);

    return { range: valid ? [start, end] : undefined, span: selector.span };
  }

  private nonnegativeInteger(value: Constraint | undefined): number | undefined {
    return value?.type === "int" && typeof value.literal === "number" && value.literal >= 0 ? value.literal : undefined;
  }

  private literalOperand(
    expr: Expr,
    scope: Scope,
    role: "index" | "arithmetic operand" | "bound" | "interpolation operand" | "regex operand" | "comprehension guard",
    resolved?: Choice,
  ): Constraint | undefined {
    const value = resolved ?? this.operandValue(expr, scope);
    const candidates = this.presentOperands(value, expr.span);
    for (const candidate of candidates) {
      const size = candidate.kind === "scalar" && typeof candidate.literal === "string" ? candidate.literal.length : 0;
      this.budget.consume(expr.span, 1 + Math.ceil(size / 32));
    }

    const first = candidates[0];
    if (!first) {
      return undefined;
    }

    if (
      candidates.length > 1 &&
      !(
        first.kind === "scalar" &&
        "literal" in first &&
        candidates.every(
          (branch) =>
            branch.kind === "scalar" &&
            branch.type === first.type &&
            sameScalar(branch.literal, first.literal) &&
            (role !== "interpolation operand" || branch.numberText === first.numberText),
        )
      )
    ) {
      fail("unsupported", `A CUE ${role} must resolve to a single concrete value`, expr.span);
    }

    if (first.kind !== "scalar") {
      return undefined;
    }

    if (!("literal" in first) || first.labelTerms !== undefined) {
      fail("unsupported", `A CUE ${role} must resolve to a single concrete value`, expr.span);
    }

    if (
      role === "arithmetic operand" &&
      isNumeric(first.literal) &&
      candidates.some((candidate) => candidate.kind === "scalar" && candidate.numberText !== first.numberText)
    ) {
      return { ...first, numberText: null };
    }

    return first;
  }

  private operandValue(expr: Expr, scope: Scope, materializeAnd = false): Choice {
    // A package scalar has no enclosing value that complete() could narrow.
    if (
      expr.kind === "reference" &&
      expr.selectors === undefined &&
      !isScopedName(expr.name) &&
      this.findLexicalScope(scope, expr.name, expr.span) === this.root
    ) {
      const field = this.field(this.root, expr.name, expr.span);
      if (field.presence === "regular" && field.references === undefined) {
        return field.value;
      }
    }

    const value = this.expr(expr, scope.closed, scope);
    // CUE v0.17 materializes and() in a value position or conjunction,
    // while an immediate concrete-operand lookup sees an incomplete result.
    return !materializeAnd && directAnd(expr) ? { branches: [], sources: value.sources } : value;
  }

  private selectorField(selector: ResolvedSelector): FieldSelector | undefined {
    if ("name" in selector) {
      return selector.definition ? undefined : selector;
    }

    return "key" in selector && typeof selector.key === "string"
      ? { name: selector.key, span: selector.span }
      : undefined;
  }

  private listItem(expr: Expr, closed: boolean, scope: Scope): Choice {
    let items = this.listItems.get(scope);
    if (!items) {
      items = new WeakMap();
      this.listItems.set(scope, items);
    }

    const cached = items.get(expr);
    if (cached) {
      return cached;
    }

    return this.resolve(expr, "list item", expr.span, () => {
      const result = this.expr(expr, closed, scope);
      items.set(expr, result);

      return result;
    });
  }

  private declaredListItem(
    expr: Expr | undefined,
    selector: ResolvedSelector,
    scope: Scope,
    closed: boolean,
  ): FieldValue | undefined {
    if (expr?.kind !== "list" || !("key" in selector) || typeof selector.key !== "number") {
      return undefined;
    }

    const item = expr.prefix[selector.key];

    return item ? { presence: "regular", value: this.listItem(item, closed, scope) } : undefined;
  }

  private structScope(expr: StructExpr, parent: Scope, closed: boolean, owner?: Binding): Scope {
    let scopes = this.scopes.get(parent);
    if (!scopes) {
      scopes = new WeakMap();
      this.scopes.set(parent, scopes);
    }

    const existing = scopes.get(expr);
    if (existing) {
      return existing;
    }

    const scope = fieldScope(expr.declarations, closed, parent, owner);
    if (scope.hasLabelBinding === true) {
      for (let enclosing: Scope | undefined = parent; enclosing; enclosing = enclosing.parent) {
        this.budget.consume(expr.span);
        const binding = enclosing.labelBinding;
        if (binding && scope.names.has(binding.name)) {
          fail("reference", `A CUE field conflicts with label binding ${binding.name}`, expr.span);
        }
      }
    }

    scopes.set(expr, scope);
    return scope;
  }

  private findLexicalScope(start: Scope, name: string, span: Span): Scope | undefined {
    for (let scope: Scope | undefined = start; scope; scope = scope.parent) {
      this.budget.consume(span);
      if (scope === this.root) {
        const fileScope = this.fileLets.get(span.file);
        if (fileScope && this.visibleLet(fileScope, name, span)) return fileScope;

        if (this.imports.get(span.file)?.has(name) === true) return this.importScope;
      }

      if (
        scope.names.has(name) ||
        scope.definitionGroups.has(name) ||
        this.visibleLet(scope, name, span) !== undefined ||
        scope.locals?.has(name) === true ||
        scope.labelBinding?.name === name
      ) {
        return scope;
      }
    }
    return undefined;
  }

  private visibleLet(scope: Scope, name: string, span: Span): LetBinding | undefined {
    const binding = scope.lets?.get(name);
    if (binding === undefined) return undefined;

    const initializer = binding.declaration.value.span;

    // The declaration's own initializer can see an outer binding with the same name.
    return initializer.file === span.file && initializer.start <= span.start && span.end <= initializer.end
      ? undefined
      : binding;
  }

  private liveLetExpression(expr: Expr, scope: Scope): Expr | undefined {
    if (!this.hasLetDeclarations || scope.parent === undefined || expr.kind !== "reference") return undefined;

    let value: Expr = expr;
    let lexical = scope;
    const bindings = new Set<LetBinding>();
    const selectors: Selector[] = [];
    while (value.kind === "reference") {
      const origin = this.findLexicalScope(lexical, value.name, value.span);
      const binding: LetBinding | undefined = origin === undefined ? undefined : this.visibleLet(origin, value.name, value.span);
      if (origin === undefined || binding === undefined) break;

      if (bindings.has(binding)) fail("cycle", "Cyclic CUE let reference", value.span);

      if (bindings.size >= limits.depth) fail("limit", "CUE let dependency depth limit exceeded", value.span);

      bindings.add(binding);
      for (const selector of value.selectors?.slice().reverse() ?? []) {
        if (!("name" in selector) && (!("index" in selector) || selector.index.kind !== "literal")) return undefined;

        this.budget.consume(selector.span);
        selectors.push(selector);
      }

      lexical = origin;
      value = binding.declaration.value;
    }

    if (bindings.size === 0) return undefined;

    if (selectors.length > 0) {
      if (value.kind !== "reference") return undefined;

      value = { ...value, selectors: [...(value.selectors ?? []), ...selectors.reverse()] };
    }

    const canLower =
      value.kind === "reference" ||
      value.kind === "arithmetic" ||
      value.kind === "integerArithmetic" ||
      value.kind === "sign" ||
      value.kind === "comparison" ||
      value.kind === "regex" ||
      value.kind === "not" ||
      value.kind === "logicalAnd" ||
      value.kind === "logicalOr" ||
      value.kind === "interpolation" ||
      (value.kind === "call" &&
        (this.scalarFunction(value, lexical) !== undefined || this.listValidatorOperator(value, lexical) !== undefined ||
          isStringListFunction(this.standardMember(value.callee, lexical, "strings")) ||
          this.standardMember(value.callee, lexical, "strings") === "Join" ||
          isNumericReducer(this.standardMember(value.callee, lexical, "list")) ||
          isListTransform(this.standardMember(value.callee, lexical, "list")) ||
          ["Unmarshal", "UnmarshalStream", "Marshal", "MarshalStream"].some((name) => this.standardMember(value.callee, lexical, "encoding/json") === name))) ||
      (value.kind === "builtin" && value.name === "len");
    if (!canLower) return undefined;

    // Lower through the existing field plans only when moving the expression
    // into the receiver would preserve every lexical lookup.
    const capture = { usesLiveFields: false, preservesScope: true };
    checkNames(
      value,
      (name, span) => {
        const origin = this.findLexicalScope(lexical, name, span);
        if (
          origin !== undefined &&
          origin !== this.root &&
          origin !== this.importScope &&
          (origin.groups.has(name) || this.visibleLet(origin, name, span) !== undefined)
        ) {
          capture.usesLiveFields = true;
        }

        if (lexical !== scope && this.findLexicalScope(scope, name, span) !== origin) capture.preservesScope = false;

        return true;
      },
      this.budget,
    );

    return capture.usesLiveFields && capture.preservesScope ? value : undefined;
  }

  private letValue(binding: LetBinding, scope: Scope, span: Span): Choice {
    const declaration = binding.declaration;

    return (binding.value ??= this.resolve(declaration, declaration.name, span, () => {
      const previous = this.letEvaluation;
      const evaluation = { readsAuthoredNumber: false };
      this.letEvaluation = evaluation;
      try {
        const value = this.markDerivedNumberSpelling(
          this.expr(declaration.value, scope.closed, scope),
          declaration.value,
          scope,
        );
        if (this.containsDeferredValues(value, evaluation.readsAuthoredNumber ? "authored" : "derived")) {
          fail("unsupported", "A CUE let value needs deferred field or numeric spelling resolution", declaration.span);
        }

        return value;
      } finally {
        this.letEvaluation = previous;
      }
    }));
  }

  private readLocalOperand(value: Choice): Choice {
    if (
      this.letEvaluation &&
      !this.letEvaluation.readsAuthoredNumber &&
      this.containsDeferredValues(value, "authored")
    ) {
      this.letEvaluation.readsAuthoredNumber = true;
    }

    return value;
  }

  private lexicalScope(start: Scope, name: string, span: Span): Scope {
    const kind = isDefinitionName(name) ? "definition" : "field";
    return this.findLexicalScope(start, name, span) ?? fail("reference", `Unknown CUE ${kind} ${name}`, span);
  }

  private declaredChild(
    expr: Expr | undefined,
    parent: Scope,
    closed: boolean,
    label: FieldSelector,
    owner: Binding | undefined,
    reportMissing: boolean,
  ): Scope | undefined {
    if (expr?.kind !== "struct") {
      return undefined;
    }

    // Resolve a declared child before evaluating unrelated siblings.
    const scope = this.structScope(expr, parent, closed, owner);
    if (scope.comprehensions || scope.embeddings) {
      return undefined;
    }

    this.materializeLabels(scope);
    if (label.definition ? scope.definitionGroups.has(label.name) : scope.groups.has(label.name)) {
      this.budget.consume(label.span);
      return scope;
    }

    if (reportMissing && !scope.dynamic?.reads) {
      const kind = label.definition ? "definition" : "field";
      fail("reference", `Unknown CUE ${kind} ${label.name}`, label.span);
    }

    return undefined;
  }

  private fieldSelection(
    owner: Scope,
    name: string,
    span: Span,
    selectors: readonly ResolvedSelector[],
    start: number,
    inheritClosure = false,
    late?: FieldValue,
    trackDefinitionReads = true,
  ): FieldValue {
    const pending: ProjectionCheck[] = [];
    let scope = owner;
    let label = { name, span };
    let selected: FieldValue | undefined;
    let observeDefinitions = trackDefinitionReads && owner.parent !== undefined;
    let index = start;
    for (; index < selectors.length; index++) {
      this.materializeLabels(scope);
      const group = scope.groups.get(label.name);
      if (!group) break;

      observeDefinitions ||= trackDefinitionReads && this.active.has(group);
      if (scope.fields.has(label.name) || scope.patterns.length > 0 || scope.comprehensions || scope.embeddings) break;

      const next = present(selectors[index]);
      const declaration = group.length === 1 ? group[0] : undefined;
      const operand = declaration?.presence === "regular" ? declaration.value : undefined;
      const item = this.declaredListItem(operand, next, scope, scope.closed);
      if (item) {
        scope.dynamic?.reads?.add(label.name);
        pending.push({ binding: group, parent: scope, name: label.name, span: next.span });
        selected = item;
        index++;
        break;
      }

      const childLabel = "name" in next ? next : this.selectorField(next);
      const child = childLabel
        ? this.declaredChild(operand, scope, scope.closed, childLabel, group, late === undefined && "name" in next)
        : undefined;
      if (!child || !childLabel) {
        break;
      }

      scope.dynamic?.reads?.add(label.name);
      pending.push({ binding: group, parent: scope, name: label.name, span: next.span });
      scope = child;
      if (childLabel.definition) {
        if (observeDefinitions || isHiddenName(childLabel.name)) {
          scope.definitionReads.add(this.definitionKey(childLabel.name));
        }

        selected = this.definitionField(scope, childLabel.name, childLabel.span, selectors, index + 1);
        index = selectors.length;
        break;
      }

      label = childLabel;
    }

    const binding = scope.groups.get(label.name);
    if (!selected && binding && this.active.has(binding)) {
      if (late) return late;

      if (index < selectors.length) {
        fail("unsupported", "Selecting from a CUE field still being unified is unsupported", label.span);
      }
    }

    // A pattern can refer to its receiver's fields before that pattern has been applied.
    if (late && !selected && !scope.fields.has(label.name) && this.active.has(scope.patterns)) return late;

    const source = selected ?? this.field(scope, label.name, label.span);
    const context = inheritClosure ? "definition" : "live";
    const receiver = inheritClosure ? this.closeSelection(source) : source;
    const field = this.select(receiver, selectors, index, context, false, observeDefinitions, late);
    if (field !== late && field.value.branches.length > 0) {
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

  private select(
    initial: FieldValue,
    selectors: readonly ResolvedSelector[],
    start: number,
    context: SelectionContext = "live",
    writtenList = false,
    observeDefinitions = false,
    late?: FieldValue,
  ): FieldValue {
    let field = initial;
    let impossibleParent: Span | undefined;
    let foldMayDefer = false;
    const fromImport = context === "importedField" || context === "importedDefinition";
    for (let index = start; index < selectors.length; index++) {
      const selector = present(selectors[index]);
      const { span } = selector;
      foldMayDefer ||= field.value.foldMayDefer === true;
      this.budget.consume(span);
      if (field.presence === "regular" && field.value.branches.length === 0) {
        return field;
      }

      if (field.value.importClosure === "view") {
        fail("unsupported", "Selecting through a copy of an imported shallow definition requires re-expansion", span);
      }

      const bracket = "key" in selector;
      const label = "name" in selector ? selector : this.selectorField(selector);
      const value =
        context === "definition" || context === "importedDefinition"
          ? activateConditionalDefaults(field.value, this.budget)
          : field.value;
      const candidates = context === "live" ? value.branches : this.presentOperands(value, span);
      const atom = candidates[0];
      const selectedGuard = value !== field.value;
      if (selectedGuard && value.branches.length === 0) {
        return { presence: "regular", value: { branches: [], sources: joinSources([span], value.sources) } };
      }

      if (fromImport && field.presence !== "regular") {
        return { presence: "regular", value: { branches: [], sources: joinSources([span], field.value.sources) } };
      }

      if (field.presence !== "regular" || field.references !== undefined || candidates.length !== 1 || !atom) {
        if (late) return late;

        fail("unsupported", "A CUE selector requires an unambiguous regular value", span);
      }

      if (
        context === "importedField" &&
        (this.context.closedConjunctions.has(field.value) ||
          field.value.importClosure !== undefined ||
          (atom.kind === "struct" && atom.closed && !this.context.shallowClosed.has(field.value)))
      ) {
        fail("unsupported", "Selecting through a re-exported CUE definition requires re-expansion", span);
      }

      if (context !== "inline" && !this.hasValue(value)) {
        impossibleParent ??= span;
      }

      if ("range" in selector) {
        field = { presence: "regular", value: this.slice(atom, selector, context, writtenList) };
        continue;
      }

      writtenList = false;
      if (bracket && typeof selector.key === "number" && atom.kind === "list") {
        const item = atom.prefix[selector.key];
        if (!item && atom.rest && context === "live") {
          if (late) return late;

          fail("unsupported", "An index into an open list tail requires a supplied element", span);
        }

        field = { presence: "regular", value: item ?? { branches: [], sources: [span] } };
        continue;
      }

      if (label && atom.kind === "struct") {
        requireResolvedConditionalFields(atom, span);
        if (label.definition) {
          const key = this.definitionKey(label.name);
          const definition = atom.definitions?.get(key);
          if (definition !== undefined) {
            if (observeDefinitions || isHiddenName(label.name)) atom.definitionReads?.add(key);

            field = { presence: atom.hiddenConstraints?.get(key) ?? "regular", value: definition };
            continue;
          }
        } else {
          const next = atom.fields.get(label.name);
          if (next) {
            field = next;
            continue;
          }
        }

        if (impossibleParent) {
          fail("unsupported", "Selecting through an impossible CUE struct is unsupported", impossibleParent);
        }

        if (late && !atom.closed) return late;

        if (!bracket && !fromImport && !selectedGuard) {
          const kind = label.definition ? "definition" : "field";
          fail("reference", `Unknown CUE ${kind} ${label.name}`, span);
        }

        if (context === "live" && !atom.closed) {
          fail("unsupported", `An index into an open struct requires a supplied field ${label.name}`, span);
        }
      } else if (!bracket) {
        if (late && atom.kind === "scalar" && atom.type === "any") return late;

        fail("unsupported", "A CUE field selector requires an unambiguous regular struct", span);
      }

      if (late && atom.kind === "scalar" && atom.type === "any") return late;

      return { presence: "regular", value: { branches: [], sources: [span] } };
    }

    if (impossibleParent && field.value.branches.length !== 0) {
      fail("unsupported", "Selecting through an impossible CUE struct is unsupported", impossibleParent);
    }

    return foldMayDefer ? { ...field, value: this.markFoldMaterialization(field.value) } : field;
  }

  private slice(atom: Atom, selector: ResolvedSlice, context: SelectionContext, writtenList: boolean): Choice {
    const { range, span } = selector;
    const sources = joinSources([span], atom.sources);
    if (range === undefined) return { branches: [], sources };

    const [start, requestedEnd] = range;
    if (atom.kind === "scalar" && atom.literal instanceof CueBytes) {
      const end = requestedEnd ?? atom.literal.length;
      if (start > end || end > atom.literal.length) return { branches: [], sources };

      this.budget.consume(span, end - start);
      return choice({ kind: "scalar", type: "bytes", literal: new CueBytes(atom.literal.data.slice(start, end)), sources });
    }

    if (atom.kind !== "list" || atom.lengthBounds?.withoutShape === true) return { branches: [], sources };

    if (requestedEnd !== undefined && start > requestedEnd) {
      return { branches: [], sources };
    }

    const length = atom.prefix.length;
    if (context === "live" && atom.rest && (requestedEnd === undefined || requestedEnd > length)) {
      fail("unsupported", "Slicing a live open list requires a fixed end within its known prefix", span);
    }

    const end = requestedEnd ?? length;
    if (start > end || end > length) {
      return { branches: [], sources };
    }

    this.budget.consume(span, end - start);

    return choice({
      kind: "list",
      prefix: atom.prefix.slice(start, end),
      rest: undefined,
      sources,
      sliceOrigin: { span, writtenList },
    });
  }

  private closeSelection(field: FieldValue): FieldValue {
    return { ...field, value: this.close(field.value, 1) };
  }

  private definitionField(
    scope: Scope,
    name: string,
    span: Span,
    path: readonly ResolvedSelector[],
    start: number,
  ): FieldValue {
    if (start < path.length) return this.definitionSelection(scope, name, span, path, start);

    return { presence: scope.hiddenConstraints?.get(name) ?? "regular", value: this.definition(scope, name, span) };
  }

  private definitionSelection(
    origin: Scope,
    name: string,
    span: Span,
    path: readonly ResolvedSelector[],
    start = 0,
  ): FieldValue {
    if (origin.hiddenConstraints?.has(name) === true) {
      fail("unsupported", "A CUE selector through a hidden constraint requires a regular declaration", span);
    }

    const cached = origin.definitions.get(this.definitionKey(name));
    if (cached) {
      return this.select({ presence: "regular", value: cached }, path, start, "definition");
    }

    const group = origin.definitionGroups.get(name);
    const declaration = group?.length === 1 ? group[0] : undefined;
    const first = present(path[start]);
    const label = "name" in first ? first : this.selectorField(first);
    const closed = declaration?.hiddenField !== true || origin.closed;
    const item = this.declaredListItem(declaration?.value, first, origin, closed);
    let field: FieldValue | undefined;
    if (item) {
      field = this.select(closed ? this.closeSelection(item) : item, path, start + 1, "definition");
    } else if (label) {
      const scope = this.declaredChild(declaration?.value, origin, closed, label, group, "name" in first);
      if (scope) {
        if (label.definition) {
          if (isHiddenName(label.name) || (group !== undefined && this.active.has(group))) {
            scope.definitionReads.add(this.definitionKey(label.name));
          }

          field = this.definitionField(scope, label.name, label.span, path, start + 1);
        } else {
          field = this.fieldSelection(scope, label.name, label.span, path, start + 1, true);
        }
      }
    }

    if (field && group) {
      if (field.value.branches.length > 0) {
        this.pendingProjections.set(group, { binding: group, definition: true, parent: origin, name, span });
      }

      return field;
    }

    if (group && this.active.has(group)) {
      fail("unsupported", "Selecting from a CUE definition still being unified is unsupported", span);
    }

    return this.select({ presence: "regular", value: this.definition(origin, name, span) }, path, start, "definition");
  }

  private fixedProjection(value: Choice, depth = 0): boolean {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      fail("limit", "CUE projection nesting limit exceeded", span);
    }

    const atom = value.branches[0];
    if (value.branches.length !== 1 || !atom) {
      return false;
    }

    switch (atom.kind) {
      case "recursive":
        return false;
      case "scalar":
        return "literal" in atom;
      case "list":
        return atom.rest === undefined && atom.prefix.every((item) => this.fixedProjection(item, depth + 1));
      case "struct":
        if (!atom.closed || atom.pattern || atom.labelRules) {
          return false;
        }

        for (const field of atom.fields.values()) {
          if (field.presence !== "regular" || field.references || !this.fixedProjection(field.value, depth + 1)) {
            return false;
          }
        }

        return true;
    }
  }

  private containsImportReexpansion(value: Choice, depth = 0): boolean {
    const span = present(value.sources[0]);
    this.budget.consume(span, 1 + value.branches.length);
    if (depth > limits.depth) {
      fail("limit", "CUE import projection depth limit exceeded", span);
    }

    if (
      (value.importClosure !== undefined && value.importClosure !== "view") ||
      this.context.closedConjunctions.has(value)
    ) {
      return true;
    }

    for (const atom of value.branches) {
      if (atom.kind === "struct") {
        if (atom.pattern !== undefined && this.containsImportReexpansion(atom.pattern, depth + 1)) {
          return true;
        }

        for (const field of atom.fields.values()) {
          if (this.containsImportReexpansion(field.value, depth + 1)) {
            return true;
          }
        }

        for (const rule of atom.labelRules ?? []) {
          if (this.containsImportReexpansion(rule.value, depth + 1)) {
            return true;
          }
        }
      }

      if (
        atom.kind === "list" &&
        (atom.prefix.some((item) => this.containsImportReexpansion(item, depth + 1)) ||
          (atom.rest !== undefined && this.containsImportReexpansion(atom.rest, depth + 1)))
      ) {
        return true;
      }
    }
    return false;
  }

  private importedValue(expr: Reference, selectors: readonly ResolvedSelector[], model: ProgramModel): Choice {
    const first = selectors[0];
    let label: FieldSelector | undefined;
    if (first !== undefined) label = "name" in first ? first : this.selectorField(first);

    const span = first?.span ?? expr.span;
    let definition: Choice | undefined;
    let exported: FieldValue | undefined;
    if (label === undefined) {
      exported = { presence: "regular", value: model.root };
    } else if (label.definition) {
      definition = model.definitions.get(label.name);
      if (definition !== undefined) exported = { presence: "regular", value: this.close(definition, 1) };
    } else {
      exported = model.fields.get(label.name);
    }

    if (!exported || exported.presence !== "regular") {
      return { branches: [], sources: joinSources([span], exported?.value.sources ?? []) };
    }

    this.deferred ||= model.deferred;
    const context = label?.definition ? "importedDefinition" : "importedField";
    const selected = this.select(exported, selectors, label === undefined ? 0 : 1, context);
    if (selected.presence !== "regular") {
      return { branches: [], sources: joinSources([span], selected.value.sources) };
    }

    if (selected.references !== undefined) {
      fail("unsupported", "A CUE import selector requires a value without deferred references", span);
    }

    const original = definition ?? selected.value;
    if (original.importClosure === "merged" || this.context.closedConjunctions.has(original)) {
      fail("unsupported", "An imported CUE conjunction requires re-expansion", span);
    }

    const shallowDefinition = this.context.shallowDefinitions.has(original);
    const value = definition === undefined && shallowDefinition ? this.close(original, 1) : selected.value;
    if (this.context.hasShallowDefinitionsOrClosedConjunctions && this.containsImportReexpansion(value)) {
      fail("unsupported", "An import containing copied CUE constraints requires re-expansion", span);
    }

    if (shallowDefinition && value.branches.some((atom) => atom.kind !== "scalar")) {
      // Direct constraints are closed recursively. CUE can re-expand a local alias
      // differently, so keep this boundary visible to later local references.
      const view: Choice = { ...value, importClosure: "view" };
      this.context.closed.set(view, view);
      return view;
    }

    return value;
  }

  private reference(
    expr: Reference,
    scope: Scope,
    allowStruct: boolean | "closeReference" = false,
    late?: FieldValue,
    allowCompositeAlias = false,
    trackDefinitionReads = true,
  ): Choice {
    const { name, span } = expr;
    const selectors = expr.selectors?.map((selector) => this.resolveSelector(selector, scope));
    const predeclared = selectors === undefined ? predeclaredType(name) : undefined;
    const origin = name.startsWith("__") && predeclared ? undefined : this.findLexicalScope(scope, name, span);
    if (origin === undefined) {
      if (predeclared) return choice({ kind: "scalar", ...predeclared, sources: [span] });

      const kind = isDefinitionName(name) ? "definition" : "field";
      fail("reference", `Unknown CUE ${kind} ${name}`, span);
    }

    const scoped = isScopedName(name);
    if (scoped && origin !== this.root && trackDefinitionReads) origin.definitionReads.add(this.definitionKey(name));

    if (scoped && selectors === undefined) {
      if (origin.hiddenConstraints?.has(name) === true) {
        fail("unsupported", "A CUE reference to a hidden constraint requires a regular declaration", span);
      }

      const value = this.definition(origin, name, span);
      if (value.importClosure === "view") {
        fail("unsupported", "A local alias of an imported shallow definition requires re-expansion", span);
      }

      return allowStruct ? this.closeReferenceValue(value, allowStruct === "closeReference") : value;
    }

    let field: FieldValue;
    let packageField = false;
    if (scoped) {
      field = this.definitionSelection(origin, name, span, present(selectors));
    } else {
      if (origin === this.importScope) {
        const binding = present(this.imports.get(span.file)?.get(name));
        if ("standard" in binding) {
          const member = selectors?.length === 1 ? this.selectorField(present(selectors[0])) : undefined;
          if (binding.standard === "list" && (member?.name === "UniqueItems" || member?.name === "IsSortedStrings")) {
            if (member.name === "UniqueItems") this.context.hasUniqueItems = true;

            return callList(member.name, [], span, this.budget);
          }

          if (binding.standard === "time" && member) return timeMember(member.name, span, this.budget);
          if (binding.standard === "encoding/json" && member) return jsonMember(member.name, span);

          fail("unsupported", "CUE standard-library members are supported only as calls", span);
        }

        return this.importedValue(expr, selectors ?? [], binding.model);
      }

      const binding = origin.labelBinding;
      if (binding?.name === name) {
        if (!this.labelValues.has(expr)) {
          fail("unsupported", "A CUE label binding must be used as a direct value constraint", span);
        }

        binding.used = true;
        return choice({ kind: "scalar", type: "string", labelTerms: [binding.token], sources: [span] });
      }

      const letBinding = this.visibleLet(origin, name, span);
      const local = origin.locals?.get(name);
      if (letBinding || local) {
        const value = letBinding ? this.letValue(letBinding, origin, span) : present(local)();
        const selected = this.select({ presence: "regular", value }, selectors ?? [], 0);
        if (selected.presence !== "regular" || selected.references !== undefined) {
          fail("unsupported", "A CUE lexical binding must select a regular value", span);
        }

        return selected.value;
      }

      packageField = origin === this.root;
      const bindingInProgress = packageField && allowStruct ? origin.groups.get(name) : undefined;
      if (bindingInProgress !== undefined && this.active.has(bindingInProgress)) {
        fail("unsupported", "close() of a field inside its own package binding requires deferred closure", span);
      }

      field = this.fieldSelection(origin, name, span, selectors ?? [], 0, false, late, trackDefinitionReads);
    }

    if (late && field === late) return late.value;

    if (late === undefined && field.references !== undefined && field.presence === "regular") {
      const authored = this.authoredInterpolation(field.value, field.references);
      if (authored !== undefined) return authored;
    }

    if (field.presence === "regular" && field.references === undefined && field.value.branches.length === 0) {
      return field.value;
    }

    if (
      packageField &&
      this.root.embeddings !== undefined &&
      selectors === undefined &&
      field.presence === "regular" &&
      field.references === undefined &&
      this.plainEmbeddingValue(field.value, 0, true)
    ) {
      return field.value;
    }

    if (
      allowStruct &&
      (packageField || scoped) &&
      field.presence === "regular" &&
      field.references === undefined &&
      (expr.selectors?.every((selector) =>
        "name" in selector || (!("kind" in selector) && selector.index.kind === "literal")
      ) ?? true)
    ) {
      const operand = this.closeReferenceValue(field.value, allowStruct === "closeReference");
      if (this.context.structOperands.has(operand) || this.context.closeDisjunctions.has(operand)) return operand;
    }

    const finalSelector = selectors?.at(-1);
    if (finalSelector && "name" in finalSelector && finalSelector.definition) {
      if (field.references !== undefined || field.presence !== "regular") {
        fail("unsupported", "A nested CUE definition selector needs a regular value", span);
      }

      return field.value;
    }

    const atom = field.value.branches[0];
    const concreteScalar = atom?.kind === "scalar" && atom.labelTerms === undefined && "literal" in atom;
    const singleStruct = allowStruct && selectors === undefined && atom?.kind === "struct";
    const indexed = selectors?.some((selector) => !("name" in selector)) === true;
    const last = selectors?.at(-1);
    const definitionSlice = scoped && last !== undefined && "range" in last && atom?.kind === "list";
    const fixedIndex =
      indexed &&
      !concreteScalar &&
      field.presence === "regular" &&
      field.references === undefined &&
      this.fixedProjection(field.value);
    if (singleStruct && !packageField) {
      fail("unsupported", "close() requires an unqualified package field for struct references", span);
    }

    if (
      field.presence !== "regular" ||
      field.references !== undefined ||
      field.value.branches.length !== 1 ||
      (!concreteScalar && !singleStruct && !definitionSlice && !fixedIndex)
    ) {
      if (
        late &&
        (allowCompositeAlias ||
          field.presence !== "regular" ||
          field.references !== undefined ||
          field.value.branches.every((branch) => branch.kind === "scalar"))
      ) {
        return late.value;
      }

      fail(
        "unsupported",
        indexed
          ? "A CUE bracket reference must resolve to a concrete scalar or fixed composite"
          : "A CUE field reference must resolve to a concrete regular scalar",
        span,
      );
    }

    return origin === this.root || scoped ? field.value : this.readLocalOperand(field.value);
  }

  private closeReferenceValue(value: Choice, direct: boolean): Choice {
    // A direct reference replaces the closure inherited from its definition.
    // A reference inside a conjunction participates with its current closure.
    const authored = this.context.beforeInheritedClosure.get(value) ?? value;
    const operand = direct ? authored : value;
    const atom = authored.branches[0];
    if (
      authored.branches.length === 1 &&
      atom?.kind === "struct" &&
      (this.context.structOperands.has(authored) ||
        this.context.shallowDefinitions.has(authored) ||
        (!atom.closed && authored.importClosure === undefined))
    ) {
      this.context.structOperands.add(operand);
    }

    return operand;
  }

  private authoredInterpolation(value: Choice, references: readonly FieldReference[]): Choice | undefined {
    const snapshots = [];
    for (const reference of references) {
      this.budget.consume(reference.span);
      if (reference.operation !== "interpolation" || reference.authored === undefined) return undefined;

      snapshots.push({ span: reference.span, authored: reference.authored });
    }

    if (snapshots.length === 0) return undefined;

    // Eager authored consumers can use these snapshots, so later completion must preserve them.
    for (const { span, authored } of snapshots) {
      authored.used = true;
      value = meet(
        value,
        choice({ kind: "scalar", type: "string", literal: authored.text, sources: [span] }),
        this.budget,
      );
    }

    return value;
  }

  private containsStruct(value: Choice, closedOnly: boolean, depth = 0): boolean {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      fail("limit", "CUE embedding nesting limit exceeded", span);
    }

    for (const atom of value.branches) {
      this.budget.consume(present(atom.sources[0]));
      if (atom.kind === "struct") {
        if (
          !closedOnly ||
          atom.closed ||
          (atom.pattern !== undefined && this.containsStruct(atom.pattern, closedOnly, depth + 1))
        ) {
          return true;
        }

        for (const field of atom.fields.values()) {
          if (this.containsStruct(field.value, closedOnly, depth + 1)) {
            return true;
          }
        }

        for (const rule of atom.labelRules ?? []) {
          if (this.containsStruct(rule.value, closedOnly, depth + 1)) {
            return true;
          }
        }
      }

      if (
        atom.kind === "list" &&
        (atom.prefix.some((item) => this.containsStruct(item, closedOnly, depth + 1)) ||
          (atom.rest !== undefined && this.containsStruct(atom.rest, closedOnly, depth + 1)))
      ) {
        return true;
      }
    }

    return false;
  }

  private checkEmbeddedOverlap(left: Choice, right: Choice): void {
    const composite = (value: Choice) => value.branches.some((atom) => atom.kind !== "scalar");
    if (composite(left) && composite(right) && (this.containsStruct(left, true) || this.containsStruct(right, true))) {
      fail("unsupported", "Combining embedded closed subfields requires shared CUE closure", present(right.sources[0]));
    }
  }

  private isWildcard(value: Choice): boolean {
    const atom = value.branches[0];
    return value.branches.length === 1 && atom?.kind === "scalar" && atom.type === "any";
  }

  private listContainsStruct(value: Choice): boolean {
    return value.branches.some(
      (atom) =>
        atom.kind === "list" &&
        (atom.prefix.some((item) => this.containsStruct(item, false)) ||
          (atom.rest !== undefined && this.containsStruct(atom.rest, false))),
    );
  }

  private checkEmbeddedPatternOverlap(
    authored: Patterns | undefined,
    generated: readonly Patterns[],
    recursive: boolean,
  ): void {
    let wildcard: Choice | undefined;
    const structural: Choice[] = [];
    for (const group of [authored, ...generated]) {
      if (!group) {
        continue;
      }

      for (const pattern of [group.pattern, ...Array.from(group.labelRules ?? [], (rule) => rule.value)]) {
        if (pattern) {
          this.budget.consume(present(pattern.sources[0]), 1 + pattern.branches.length);
          if (pattern.branches.some((atom) => atom.kind !== "scalar")) {
            structural.push(pattern);
          } else if (this.isWildcard(pattern)) {
            wildcard = pattern;
          }
        }
      }
    }

    if (recursive && wildcard && structural.some((value) => this.listContainsStruct(value))) {
      fail(
        "unsupported",
        "Wildcard patterns on embedded CUE lists require deferred closure",
        present(wildcard.sources[0]),
      );
    }

    if (structural.length > 1 && structural.some((value) => this.containsStruct(value, true))) {
      fail(
        "unsupported",
        "Combining embedded structural label rules requires shared CUE closure",
        present(present(structural[0]).sources[0]),
      );
    }
  }

  private materializeComprehensions(scope: Scope): void {
    const state = scope.comprehensions;
    if (!state || state.fields !== undefined || state.reads !== undefined || state.failure !== undefined) {
      return;
    }

    const first = present(state.declarations[0]);
    if (
      scope.dynamic ||
      (state.orderedPartition !== true &&
        scope.embeddings?.declarations.some((declaration) => declaration.kind === "embedding") === true)
    ) {
      fail(
        "unsupported",
        "Combining a CUE struct comprehension with computed labels or definition embeddings in the same scope is unsupported",
        first.span,
      );
    }

    for (const node of state.declarations) {
      checkComprehension(node, (name, span) => this.findLexicalScope(scope, name, span) !== undefined, this.budget);
    }

    const fields = new Map<string, FieldValue[]>();
    const generatedPatterns: Patterns[] = [];
    const reads = new Set<string>();
    let closureSources: readonly Span[] | undefined;
    let recursive = false;
    const contributions = { shallow: false, count: 0 };
    let nested: NestedDefinitions = {};
    state.reads = reads;
    try {
      for (const node of state.declarations) {
        const yielded: Struct[] = [];
        const collect = (value: Choice) => {
          if (value.branches.length === 0) {
            state.failure ??= value.sources;
            return false;
          }

          const atom = present(value.branches[0]);
          if (value.branches.length !== 1 || atom.kind !== "struct" || atom.conditionalGuards !== undefined) {
            fail("unsupported", "A CUE struct comprehension must yield an unambiguous struct", node.body.span);
          }

          this.checkEmbeddedClosures(atom);
          state.producedStruct = true;
          yielded.push(atom);
          contributions.count++;
          contributions.shallow ||= this.context.shallowClosed.has(value) || this.shallowEmbeddingValues.has(value);
          return true;
        };
        const expanded = this.comprehension(node, scope, scope.closed, (body, bodyScope) => {
          const expressions = body.kind === "embeddingGroup" ? body.values : [body];

          return expressions.every((expr) => collect(this.embeddingValue(expr, bodyScope, true)));
        });
        if (!expanded) {
          state.failure ??= [node.span];
          continue;
        }

        for (const atom of yielded) {
          if (atom.hasEllipsis) state.hasEllipsis = true;

          if (atom.definitions) nested = combineDefinitions(nested, atom, this.budget, 0, node.body.span);

          if (atom.closed) {
            if (this.context.composedPatternClosure.has(atom)) {
              fail("unsupported", "Embedding intersecting CUE label closures is unsupported", node.body.span);
            }

            closureSources = joinSources(closureSources ?? [], atom.sources);
            recursive ||= this.context.recursiveClosure.has(atom);
          }

          if (atom.pattern || atom.labelRules) {
            this.budget.consume(node.span, 1 + (atom.labelRules?.length ?? 0));
            generatedPatterns.push({
              pattern: atom.pattern,
              ...(atom.labelRules ? { labelRules: atom.labelRules } : {}),
            });
          }

          for (const [key, field] of atom.fields) {
            this.budget.consume(node.span, 1 + Math.ceil(key.length / 32));
            // Apply the body's patterns once, together with the receiving struct's patterns.
            const hasPatterns = atom.pattern !== undefined || atom.labelRules !== undefined;
            if (hasPatterns && !this.context.directStructs.has(atom) && this.fieldPattern(key, atom)) {
              fail(
                "unsupported",
                "A composed CUE comprehension body cannot contribute a field constrained by its own patterns",
                node.body.span,
              );
            }

            if (atom.closed && field.references !== undefined) {
              fail("unsupported", "A closed embedding with deferred CUE references is unsupported", node.body.span);
            }

            const raw = hasPatterns ? this.context.beforePattern.get(field) : undefined;
            const value = this.generatedFieldClosure(raw ?? field.value, 0);
            const contribution = value === field.value ? field : { ...field, value };
            const previous = fields.get(key);
            if (previous) {
              previous.push(contribution);
            } else {
              fields.set(key, [contribution]);
            }
          }
        }
      }

      if (
        contributions.shallow &&
        (scope.hasEllipsis || (state.hasEllipsis && (contributions.count > 1 || scope.groups.size > 0)))
      ) {
        fail("unsupported", "Combining CUE ellipses and embedded shallow closure needs shared closure", first.span);
      }

      if (scope.embeddings && (closureSources !== undefined || generatedPatterns.length > 0)) {
        fail("unsupported", "Combining embeddings with generated closure or patterns requires shared evaluation", first.span);
      }

      for (const [key, contributions] of fields) {
        if (reads.has(key)) {
          const original = scope.fields.get(key);
          if (!contributions.every((contribution) => this.repeatsConcreteField(original, contribution))) {
            fail(
              "unsupported",
              "A CUE struct comprehension cannot change a field it used during expansion",
              present(present(contributions[0]).value.sources[0]),
            );
          }
        }
      }

      if (closureSources) {
        this.checkEmbeddedPatternOverlap(this.authoredPatterns(scope), generatedPatterns, recursive);
        state.embeddedClosure = { sources: closureSources, recursive };
      }

      if (generatedPatterns.length > 0) {
        if (reads.size > 0) {
          for (const key of reads) {
            const original = scope.fields.get(key);
            if (!original) {
              continue;
            }

            const constrained = this.applyFieldPattern(key, original, undefined, generatedPatterns);
            if (constrained !== original && !this.repeatsConcreteField(original, constrained)) {
              fail(
                "unsupported",
                "A generated CUE pattern cannot change a field used during comprehension expansion",
                present(constrained.value.sources[0]),
              );
            }
          }

          // Recheck cached fields against the final rules after their values are proven stable.
          for (const key of reads) {
            scope.fields.delete(key);
          }
        }

        state.generatedPatterns = generatedPatterns;
      }

      for (const key of fields.keys()) {
        scope.fields.delete(key);
      }

      state.fields = fields;
      if (nested.definitions) state.nestedDefinitions = nested;
    } finally {
      state.reads = undefined;
    }
  }

  private generatedFieldClosure(value: Choice, depth: number): Choice {
    const span = present(value.sources[0]);
    this.budget.consume(span, 1 + value.branches.length);
    if (depth > limits.depth) fail("limit", "CUE generated closure exceeds the nesting limit", span);

    const child = (part: Choice) => this.generatedFieldClosure(part, depth + 1);
    let replacements: Map<Atom, Atom> | undefined;
    for (const atom of value.branches) {
      if (atom.kind === "struct") {
        let fields: Map<string, FieldValue> | undefined;
        for (const [name, field] of atom.fields) {
          this.budget.consume(span);
          const part = child(field.value);
          if (part === field.value) continue;

          if (fields === undefined) {
            this.budget.consume(span, atom.fields.size);
            fields = new Map(atom.fields);
          }

          fields.set(name, { ...field, value: part });
        }

        if (fields !== undefined || (atom.closed && atom.generatedClosure !== true)) {
          (replacements ??= new Map()).set(atom, {
            ...atom,
            fields: fields ?? atom.fields,
            ...(atom.closed ? { generatedClosure: true } : {}),
          });
        }
      } else if (atom.kind === "list") {
        const prefix = atom.prefix.map(child);
        const rest = atom.rest === undefined ? undefined : child(atom.rest);
        if (rest !== atom.rest || prefix.some((part, index) => part !== atom.prefix[index])) {
          (replacements ??= new Map()).set(atom, { ...atom, prefix, rest });
        }
      }
    }

    if (replacements === undefined) return value;

    const branches: Atom[] = [];
    for (const atom of value.branches) {
      const branch = replacements.get(atom) ?? atom;
      replacements.set(atom, branch);
      branches.push(branch);
    }

    return replaceBranches(value, branches, replacements, this.budget);
  }

  private repeatsConcreteField(original: FieldValue | undefined, contribution: FieldValue): boolean {
    if (
      original?.presence !== "regular" ||
      contribution.presence !== "regular" ||
      original.references !== undefined ||
      contribution.references !== undefined
    ) {
      return false;
    }

    const left = original.value.branches[0];
    if (original.value.branches.length !== 1 || left?.kind !== "scalar" || !("literal" in left)) {
      return false;
    }

    return (
      contribution.value.branches.length > 0 &&
      contribution.value.branches.every((right) => {
        const span = present(right.sources[0]);
        const textUnits = right.kind === "scalar" && typeof right.literal === "string" ? right.literal.length : 0;
        this.budget.consume(span, 1 + Math.ceil(textUnits / 32));

        return (
          right.kind === "scalar" &&
          left.type === right.type &&
          sameScalar(left.literal, right.literal) &&
          left.numberText === right.numberText
        );
      })
    );
  }

  private namedEmbeddings(scope: Scope): NamedEmbeddings | undefined {
    const state = scope.embeddings;
    if (state === undefined || state.reads !== undefined) return undefined;

    if (state.value) return state.value;

    const fields = new Map<string, FieldValue[]>();
    const definitions: Struct[] = [];
    const lexicalScopes = new Set<symbol>();
    const reads = new Set<string>();
    const remaining: Choice[] = [];
    let hasEllipsis = false;
    let hasStruct = false;
    let shallow = false;
    let closure: EmbeddingClosure | undefined;
    state.reads = reads;
    try {
      for (const declaration of state.declarations) {
        this.budget.consume(declaration.span);
        let value: Choice;
        if (declaration.kind !== "embedding") {
          value = this.operandValue(declaration.value, scope, true);
        } else {
          const origin = this.lexicalScope(scope, declaration.name, declaration.span);
          if (origin.parent !== undefined) origin.definitionReads.add(this.definitionKey(declaration.name));

          if (origin.hiddenConstraints?.has(declaration.name) === true) {
            fail("unsupported", "Embedding a hidden definition constraint requires a regular declaration", declaration.span);
          }

          value = this.definition(origin, declaration.name, declaration.span);
        }

        const atom = value.branches.length === 1 ? value.branches[0] : undefined;
        const nested = scope.parent !== undefined;
        const shallowValue = nested && this.context.shallowClosed.has(value);
        const shallowDefinition = shallowValue && declaration.kind === "embedding";
        shallow ||= shallowValue;
        if (nested && atom?.kind === "struct" && atom.closed) {
          const recursive = declaration.kind === "embedding" || this.context.recursiveClosure.has(atom);
          closure = {
            sources: joinSources(closure?.sources ?? [], atom.sources),
            recursive: closure?.recursive === true || recursive,
          };
          shallow ||= !recursive;
        }

        if (value.structuralProductHistory !== undefined || atom?.kind !== "struct" ||
          atom.conditionalGuards !== undefined || atom.pattern || atom.labelRules) {
          if (nested && value.branches.some((branch) =>
            branch.kind === "struct" &&
            (branch.conditionalGuards !== undefined || (branch.closed && (atom === undefined || branch.hasEllipsis || scope.hasEllipsis))),
          )) {
            fail("unsupported", "A struct embedding with unresolved conditional fields or branch-local closure needs shared evaluation", declaration.span);
          }

          remaining.push(this.openEmbedding(value, scope));
          continue;
        }

        hasStruct = true;
        if (atom.definitions) definitions.push(atom);

        this.checkEmbeddedClosures(atom);
        hasEllipsis ||= atom.hasEllipsis === true;

        for (const token of atom.lexicalScopes ?? []) {
          this.budget.consume(declaration.span);
          lexicalScopes.add(token);
        }

        for (const [name, field] of atom.fields) {
          this.budget.consume(declaration.span, 1 + Math.ceil(name.length / 32));
          const embedded = shallowDefinition ? { ...field, value: this.close(field.value, 1) } : field;
          const group = fields.get(name);
          if (group) group.push(embedded);
          else fields.set(name, [embedded]);
        }
      }

      if (shallow && (scope.hasEllipsis || (hasEllipsis && (state.declarations.length > 1 || scope.groups.size > 0)))) {
        fail(
          "unsupported",
          "Combining CUE ellipses and embedded shallow closure needs shared closure",
          present(state.declarations[0]).span,
        );
      }

      const result = { fields, definitions, lexicalScopes, hasEllipsis, hasStruct, remaining, closure };
      for (const name of reads) {
        const group = fields.get(name);
        if (group || this.residualEmbeddingAffects(result, name)) {
          fail(
            "unsupported",
            "A CUE embedding cannot change a receiver field it read before expansion",
            group ? present(present(group[0]).value.sources[0]) : present(remaining[0]?.sources[0]),
          );
        }
      }

      return (state.value = result);
    } finally {
      delete state.reads;
    }
  }

  private openEmbedding(value: Choice, scope: Scope): Choice {
    return this.mapEmbeddingBranches(value, (branch) => {
      const span = present(branch.sources[0]);
      if (branch.kind !== "struct" || !branch.closed) return branch;

      if ([...branch.fields].some(([name, field]) =>
        scope.groups.has(name) && field.value.branches.some((member) => member.kind !== "scalar"),
      )) {
        fail("unsupported", "A closed embedding with overlapping composite fields requires shared closure", span);
      }

      const structure = { ...branch, closed: false };
      delete structure.labelClosures;
      delete structure.recursivelyClosed;
      return structure;
    });
  }

  private checkEmbeddedClosures(atom: Struct): void {
    if (this.checkedEmbeddedClosures.has(atom)) return;

    const checked = new WeakSet<Choice>();
    const visit = (value: Choice, depth: number): void => {
      const span = present(value.sources[0]);
      this.budget.consume(span, 1 + value.branches.length);
      if (depth > limits.depth) fail("limit", "CUE embedding closure exceeds the nesting limit", span);

      if (checked.has(value)) return;

      checked.add(value);
      for (const branch of value.branches) {
        if (branch.kind === "struct") {
          if (branch.closed && branch.hasEllipsis) {
            fail("unsupported", "Embedding nested CUE ellipses across independent closure requires re-expansion", span);
          }

          for (const field of branch.fields.values()) visit(field.value, depth + 1);
          if (branch.pattern) visit(branch.pattern, depth + 1);

          for (const rule of branch.labelRules ?? []) visit(rule.value, depth + 1);
        } else if (branch.kind === "list") {
          for (const item of branch.prefix) visit(item, depth + 1);
          if (branch.rest) visit(branch.rest, depth + 1);
        }
      }
    };
    for (const field of atom.fields.values()) visit(field.value, 0);
    this.checkedEmbeddedClosures.add(atom);
  }

  private plainEmbeddingNamespace(value: Choice, depth: number): boolean {
    if (this.nonLiveScalar(value)) {
      return value.branches.every((atom) => atom.kind === "scalar" && atom.labelTerms === undefined);
    }

    if (!isDefinitionNamespace(value) || liveNestedDefinitions.has(value)) return false;

    const span = present(value.sources[0]);
    if (depth > limits.depth) fail("limit", "CUE embedding definition overlap exceeds the nesting limit", span);

    const atom = value.branches[0];
    if (atom?.kind !== "struct" || atom.definitions === undefined) return false;

    this.budget.consume(span, atom.definitions.size);
    for (const definition of atom.definitions.values()) {
      const body = this.context.authoredDefinitionBodies.get(definition);
      if (body && this.plainDefinitionBody(body, depth + 1, true)) continue;

      if (!this.plainEmbeddingNamespace(definition, depth + 1)) return false;
    }

    return true;
  }

  private plainEmbeddingValue(value: Choice, depth = 0, merged = false): boolean {
    const span = present(value.sources[0]);
    this.budget.consume(span, 1 + value.branches.length);
    if (depth > limits.depth) fail("limit", "CUE embedding overlap exceeds the nesting limit", span);

    if (
      merged
        ? depth > 0 && value.conjoinedDefaults === "competing"
        : value.conjoinedDefaults !== undefined ||
          value.nestedDefaults === true ||
          value.unresolvedDefaults === true ||
          value.patternDefaults === "ambiguous"
    ) {
      return false;
    }

    return value.branches.every((atom) => {
      if (atom.kind === "scalar") return atom.labelTerms === undefined;

      if (value.branches.length !== 1) return false;

      const plain = (child: Choice) => this.plainEmbeddingValue(child, depth + 1, merged);
      if (atom.kind === "list") {
        return (
          inheritsListClosure(atom) &&
          atom.sortedStrings !== true &&
          atom.contains === undefined &&
          atom.matches === undefined &&
          atom.sliceOrigin === undefined &&
          atom.prefix.every(plain) &&
          (atom.rest === undefined || plain(atom.rest))
        );
      }

      if (
        atom.kind === "recursive" ||
        atom.closed ||
        atom.pattern ||
        atom.labelRules ||
        atom.conditionalGuards !== undefined ||
        (atom.definitions !== undefined && !this.plainEmbeddingNamespace(value, depth))
      ) {
        return false;
      }

      for (const field of atom.fields.values()) {
        if (field.references !== undefined || !plain(field.value)) return false;
      }

      return true;
    });
  }

  private checkEmbeddingListClosure(fields: readonly FieldValue[], hasPattern: boolean): void {
    const traits = { wildcard: false, listStruct: false };
    const inspect = (value: Choice, inList: boolean, depth: number): void => {
      const span = present(value.sources[0]);
      this.budget.consume(span, 1 + value.branches.length);
      if (depth > limits.depth) fail("limit", "CUE embedding overlap exceeds the nesting limit", span);

      traits.wildcard ||= this.isWildcard(value);
      for (const atom of value.branches) {
        if (atom.kind === "list") {
          for (const item of atom.prefix) inspect(item, true, depth + 1);
          if (atom.rest && !this.isWildcard(atom.rest)) inspect(atom.rest, true, depth + 1);
        } else if (atom.kind === "struct") {
          traits.listStruct ||= inList;
          for (const field of atom.fields.values()) inspect(field.value, inList, depth + 1);
        }
      }
    };
    for (const field of fields) inspect(field.value, false, 0);
    if (traits.listStruct && (hasPattern || traits.wildcard)) {
      fail(
        "unsupported",
        "Patterns or wildcards overlapping embedded lists of CUE structs need deferred closure",
        present(present(fields[0]).value.sources[0]),
      );
    }
  }

  private storeNamedField(
    scope: Scope,
    name: string,
    embedded: readonly FieldValue[],
    authored?: FieldValue,
  ): FieldValue {
    const pattern = this.fieldPattern(name, this.authoredPatterns(scope));
    if (
      embedded.length === 1 &&
      authored === undefined &&
      (pattern === undefined ||
        (!this.isWildcard(pattern) && !pattern.branches.some((branch) => branch.kind !== "scalar")))
    ) {
      return this.storeField(scope, name, present(embedded[0]));
    }

    const open = (field: FieldValue) => this.context.beforeInheritedClosure.get(field.value) ?? field.value;
    const fields = [...embedded.map((field) => ({ ...field, value: open(field) })), ...(authored ? [authored] : [])];
    if (pattern) fields.push({ presence: "optional", value: pattern });

    for (const field of fields) {
      if (field.references !== undefined || !this.plainEmbeddingValue(field.value)) {
        fail(
          "unsupported",
          "Overlapping CUE embeddings need ordinary fields without deferred references or independent closure",
          present(field.value.sources[0]),
        );
      }
    }

    this.checkEmbeddingListClosure(fields, pattern !== undefined);

    const marked = (field: FieldValue) =>
      field.value.defaults !== undefined ||
      field.value.disjunctiveConjuncts?.marked === true ||
      field.value.patternDefaults === "marked";
    // Apply hard constraints before combining preferences. A constraint can
    // remove one preference and leave another valid even when both defaults
    // would be ambiguous in isolation.
    const ordered = [...fields.filter((field) => !marked(field)), ...fields.filter(marked)];
    const first = present(ordered[0]);
    let { presence, value } = first;
    for (const field of ordered.slice(1)) {
      presence = withPresence(presence, field.presence);
      value = this.meet(
        value,
        field.value,
        pattern !== undefined ||
          value.disjunctiveConjuncts?.marked === true ||
          field.value.disjunctiveConjuncts?.marked === true,
      );
    }

    if (!this.plainEmbeddingValue(value, 0, true)) {
      fail("unsupported", "This overlapping CUE embedding requires branch-local evaluation", present(value.sources[0]));
    }

    if (value.conjoinedDefaults === "competing" && value.defaults === undefined && value.branches.length > 1) {
      value = { ...value, unresolvedDefaults: true };
    }

    // The receiver supplies named fields and patterns before recursive closure.
    if (
      scope.parent !== undefined &&
      (scope.embeddings?.value?.closure?.recursive === true ||
        embedded.some((field) => this.context.beforeInheritedClosure.has(field.value)))
    ) {
      value = this.close(value, 1);
    }

    const result = this.markClosedAliasDestination({ presence, value });
    scope.fields.set(name, result);
    return result;
  }

  private struct(declarations: readonly Declaration[], scope: Scope, span: Span): Struct {
    if (scope.dynamic?.reads) {
      fail("unsupported", "A dynamic label cannot read its containing struct before its labels resolve", span);
    }

    this.materializeComprehensions(scope);
    const embeddings = this.namedEmbeddings(scope);
    this.materializeLabels(scope);
    const fields = new Map<string, FieldValue>();
    const patterns = this.pattern(scope);
    const lexicalScopes = new Set(embeddings?.lexicalScopes);
    for (const [name, group] of scope.definitionGroups) {
      this.definition(scope, name, present(group[0]).span);
    }

    for (const [name, group] of embeddings?.fields ?? []) {
      if (!scope.groups.has(name)) {
        fields.set(name, this.field(scope, name, present(present(group[0]).value.sources[0]), true));
      }
    }
    for (const [name, group] of scope.groups) {
      const first = present(group[0]);
      fields.set(name, this.field(scope, name, first.span, true));
    }
    for (const [name, generated] of scope.comprehensions?.fields ?? []) {
      if (!fields.has(name)) {
        fields.set(name, this.field(scope, name, present(present(generated[0]).value.sources[0]), true));
      }
    }

    const authoredFieldOrder = declarations.every(
      (declaration) =>
        declaration.kind !== "embedding" && declaration.kind !== "fileEmbedding" && declaration.kind !== "structEmbedding" &&
        declaration.kind !== "dynamicField" && declaration.kind !== "comprehension",
    );

    const hiddenConstraints = scope.hiddenConstraints === undefined
      ? undefined
      : new Map([...scope.hiddenConstraints].map(([name, presence]) => [this.definitionKey(name), presence]));
    let nested: NestedDefinitions = scope.definitions.size > 0
      ? {
          definitions: scope.definitions,
          definitionReads: scope.definitionReads,
          ...(hiddenConstraints === undefined ? {} : { hiddenConstraints }),
        }
      : {};
    for (const embedded of embeddings?.definitions ?? []) {
      nested = combineDefinitions(nested, embedded, this.budget, 0, span);
    }

    if (scope.comprehensions?.nestedDefinitions) {
      nested = combineDefinitions(nested, scope.comprehensions.nestedDefinitions, this.budget, 0, span);
    }

    if (this.referencedScopes.has(scope.token)) lexicalScopes.add(scope.token);

    const hasEllipsis =
      scope.hasEllipsis || embeddings?.hasEllipsis === true || scope.comprehensions?.hasEllipsis === true;
    const atom: Struct = {
      kind: "struct",
      fields,
      ...(lexicalScopes.size > 0 ? { lexicalScopes } : {}),
      ...nested,
      pattern: undefined,
      ...patterns,
      closed: false,
      ...(hasEllipsis ? { hasEllipsis: true } : {}),
      sources: [span],
      ...(authoredFieldOrder ? { authoredFieldOrder: true } : {}),
    };
    const embeddedClosure = (embeddings?.remaining.length ?? 0) > 0
      ? undefined
      : embeddings?.closure ?? scope.comprehensions?.embeddedClosure;

    if (!embeddedClosure) {
      this.context.directStructs.add(atom);
      return atom;
    }

    // At package scope an embedded closure applies only to the root labels.
    const recursive = embeddedClosure.recursive && scope.parent !== undefined;
    return this.applyEmbeddingClosure(atom, { ...embeddedClosure, recursive });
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
    this.context.structOperands.add(value);
    return value;
  }

  private meet(left: Choice, right: Choice, fromPattern = false, depth = 0, shareClosure = false): Choice {
    const result = meet(left, right, this.budget, depth, fromPattern, shareClosure);
    const leftDisjunction = this.context.closeDisjunctions.has(left);
    const rightDisjunction = this.context.closeDisjunctions.has(right);
    if (this.context.structOperands.has(left) && this.context.structOperands.has(right)) {
      this.context.structOperands.add(result);
    }
    if (
      (leftDisjunction && (rightDisjunction || this.context.structOperands.has(right))) ||
      (rightDisjunction && this.context.structOperands.has(left))
    ) {
      this.context.closeDisjunctions.add(result);
    }

    if (this.context.shallowClosed.has(left) || this.context.shallowClosed.has(right)) {
      this.context.shallowClosed.add(result);
    }
    if (this.context.shallowAfterMaterialization.has(left) || this.context.shallowAfterMaterialization.has(right)) {
      this.context.shallowAfterMaterialization.add(result);
    }

    if (this.context.closedConjunctions.has(left) || this.context.closedConjunctions.has(right)) {
      this.context.closedConjunctions.add(result);
    }

    const merged = result.branches[0];
    const a = left.branches[0];
    const b = right.branches[0];
    if (result.branches.length === 1 && merged?.kind === "struct" && a?.kind === "struct" && b?.kind === "struct") {
      if (this.context.recursiveClosure.has(a) || this.context.recursiveClosure.has(b)) {
        this.context.recursiveClosure.add(merged);
      }

      if (
        this.context.composedPatternClosure.has(a) ||
        this.context.composedPatternClosure.has(b) ||
        (a.closed && (b.pattern !== undefined || b.labelRules !== undefined)) ||
        (b.closed && (a.pattern !== undefined || a.labelRules !== undefined))
      ) {
        this.context.composedPatternClosure.add(merged);
      }
    }

    return result;
  }

  private checkSliceClosure(value: Choice, depth: number): void {
    for (const branch of value.branches) {
      this.budget.consume(present(branch.sources[0]));
      if (
        branch.kind === "list" &&
        branch.sliceOrigin &&
        (depth !== 0 || (!branch.sliceOrigin.writtenList && branch.prefix.length !== 0))
      ) {
        fail(
          "unsupported",
          "Closing a list supplied only by a slice requires deferred closure",
          branch.sliceOrigin.span,
        );
      }
    }
  }

  private closeStruct(expr: Extract<Expr, { kind: "close" }>, closed: boolean, scope: Scope, owner?: Binding): Choice {
    if (this.findLexicalScope(scope, "close", expr.span)) {
      fail("unsupported", "Cannot call a field that shadows the close builtin", expr.span);
    }

    const referenceMode = expr.value.kind === "reference" ? "closeReference" : true;
    const value = this.expr(expr.value, closed, scope, owner, referenceMode);
    if (value.branches.length === 0) {
      return value;
    }

    const call = expr.value.kind === "builtin" ? expr.value.name : undefined;
    const readsDisjunction = call === "or" || this.context.closeDisjunctions.has(value);
    if (expr.value.kind === "close" && this.context.materializedCloseCalls.has(value)) return value;

    if (readsDisjunction) {
      if (
        value.unresolvedDefaults === true ||
        value.unresolvedListDefaults === true ||
        value.patternDefaults === "ambiguous" ||
        value.conjoinedDefaults === "competing"
      ) {
        fail("unsupported", "close() needs a struct default that resolves without branch-local evaluation", expr.span);
      }

      const resolved = this.closeDisjunctionValue(value, expr.value.span);
      const candidates = presentOperandBranches(resolved, (units) => {
        this.budget.consume(expr.span, units);
      });
      const branches = candidates.map((atom) =>
        atom.kind === "struct" && !atom.closed ? this.readCloseFields(atom, expr.span) : atom,
      );
      const selected = builtinOperand({ branches, sources: resolved.sources }, this.budget, expr.value.span);
      if (selected?.kind !== "struct") return { branches: [], sources: joinSources([expr.span], value.sources) };

      if (selected.closed) {
        fail("unsupported", "close() of a disjunction with inherited closure requires re-expansion", expr.span);
      }

      // A disjunction is read as a value before the builtin can mark its vertex closed.
      // The chosen struct keeps its existing nested closure and the other alternatives are discarded.
      return this.materializeClose(selected, expr.span);
    }

    // The pinned evaluator rejects a direct and() argument, but not a field alias of its result.
    if (
      call === "and" ||
      value.branches.every((branch) => branch.kind === "list" || (branch.kind === "scalar" && branch.type !== "any"))
    ) {
      return { branches: [], sources: joinSources([expr.span], value.sources) };
    }

    if (!this.context.structOperands.has(value)) {
      fail(
        "unsupported",
        "close() requires a struct with known closure provenance",
        expr.span,
      );
    }

    const replacements = new Map<Atom, Atom>();
    for (const atom of value.branches) {
      this.budget.consume(expr.span);
      if (atom.kind !== "struct") fail("unsupported", "close() requires struct alternatives", expr.span);

      // CUE reads the generated field names before it closes the receiver.
      // The read needs a concrete guard or its own default, but does not prune
      // alternatives that can be selected by subsequently supplied data.
      for (const guard of atom.conditionalGuards?.values() ?? []) {
        if (conditionalGuardDefault(guard, this.budget) === undefined) {
          return { branches: [], sources: joinSources([expr.span], guard.domain.sources) };
        }
      }

      replacements.set(atom, this.shallowCloseAtom(atom, expr.span));
    }

    // Keep the ordinary single-struct path and its closure metadata.
    const only = value.branches[0];
    const first = only && present(replacements.get(only));
    const base = { ...value };
    delete base.importClosure;
    const result = value.branches.length === 1 && first?.kind === "struct"
      ? this.structOperand(first)
      : {
          ...replaceBranches(base, [...replacements.values()], replacements, this.budget),
          sources: joinSources([expr.span], value.sources),
        };
    this.context.structOperands.add(result);
    this.context.shallowClosed.add(result);
    if (this.context.closedConjunctions.has(value)) {
      this.context.closedConjunctions.add(result);
    }

    return result;
  }

  private closeDisjunctionValue(value: Choice, span: Span): Choice {
    if (!operandBranches(value).some((atom) => atom.kind === "struct" && atom.conditionalGuards !== undefined)) {
      return value;
    }

    const groups = new Set<ReadonlyMap<string, ConditionalGuard>>();
    const materialized = new Set<ReadonlyMap<string, ConditionalGuard>>();
    const replacements = new Map<Atom, Atom>();
    for (const atom of value.branches) {
      this.budget.consume(span);
      if (atom.kind !== "struct" || atom.conditionalGuards === undefined) {
        replacements.set(atom, atom);
        continue;
      }

      const guards = atom.conditionalGuards;
      groups.add(guards);
      for (const guard of guards.values()) {
        if (conditionalGuardDefault(guard, this.budget) === undefined) {
          fail("unsupported", "close() of a disjunction with late field selection needs deferred materialization", span);
        }
      }

      const selected = activateConditionalGuards(atom, this.budget);
      if (selected !== undefined) {
        replacements.set(atom, selected);
        materialized.add(guards);
      }
    }

    if (materialized.size !== groups.size) {
      fail("unsupported", "close() of a disjunction with late field selection needs deferred materialization", span);
    }

    return replaceBranches(value, [...replacements.values()], replacements, this.budget);
  }

  private shallowCloseAtom(atom: Struct, span: Span): Struct {
    for (const field of atom.fields.values()) {
      this.checkSliceClosure(field.value, 1);
    }
    if (atom.pattern) {
      this.checkSliceClosure(atom.pattern, 1);
    }

    for (const rule of atom.labelRules ?? []) {
      this.checkSliceClosure(rule.value, 1);
    }

    const closedAtom = closeLabels({ ...atom, sources: joinSources([span], atom.sources) });
    if (this.context.directStructs.has(atom)) {
      this.context.directStructs.add(closedAtom);
    }

    if (this.context.recursiveClosure.has(atom)) {
      this.context.recursiveClosure.add(closedAtom);
    }

    if (this.context.composedPatternClosure.has(atom)) {
      this.context.composedPatternClosure.add(closedAtom);
    }

    return closedAtom;
  }

  private readCloseFields(atom: Struct, span: Span): Struct {
    const needsRead = this.deferred && [...atom.fields.values()].some((field) =>
      field.presence === "regular" &&
      (field.references !== undefined || this.containsDeferredValues(field.value)),
    );
    let read = atom;
    if (needsRead) {
      if (hasCapturedDefinitions(atom)) {
        fail("unsupported", "close() materialization needs the original receiver for a nested definition", span);
      }

      try {
        read = resolveCloseFields(atom, this.budget);
      } catch (error) {
        if (error instanceof CueError && (error.diagnostic.code === "incomplete" || error.diagnostic.code === "required")) {
          throw new CueError({
            ...error.diagnostic,
            code: "unsupported",
            message: "close() of a disjunction with unresolved fields needs materialization after unification",
            sources: joinSources([span], error.diagnostic.sources),
          });
        }

        throw error;
      }

      if (!viable(read, this.budget)) {
        fail("unsupported", "close() of a disjunction with conflicting live fields needs branch-local evaluation", span);
      }
    }

    const { deferredConditionalFields, ...shape } = read;
    let fields: Map<string, FieldValue> | undefined;
    for (const [name, field] of read.fields) {
      this.budget.consume(span);
      if (field.defaultedGuard === undefined) continue;

      // Copy each selector's domain after its default has been read by the
      // computations in the selected arm.
      if (fields === undefined) {
        this.budget.consume(span, read.fields.size);
        fields = new Map(read.fields);
      }

      const { defaultedGuard, ...constraint } = field;
      fields.set(name, { ...constraint, value: defaultedGuard });
    }

    return fields === undefined && deferredConditionalFields === undefined
      ? read
      : { ...shape, fields: fields ?? read.fields };
  }

  private materializeClose(atom: Struct, span: Span): Choice {
    const fields = new Map<string, FieldValue>();
    for (const [name, field] of atom.fields) {
      this.budget.consume(span);
      if (field.presence !== "regular") continue;

      if (field.references !== undefined) {
        fail("unsupported", "close() of a disjunction with deferred fields requires materialization after unification", span);
      }

      fields.set(name, field);
    }

    const { labelRules, labelClosures, hasEllipsis, ...struct } = atom;
    const result = this.structOperand({ ...struct, fields, pattern: undefined, sources: joinSources([span], atom.sources) });
    this.context.materializedCloseCalls.add(result);
    this.context.shallowAfterMaterialization.add(result);
    return result;
  }

  private closePatterns(atom: Struct, depth: number): Patterns {
    const pattern = atom.pattern;
    if (!atom.labelRules) {
      return { pattern: pattern && this.close(pattern, depth + 1) };
    }

    const span = present(atom.sources[0]);
    const byMatcher = new Map<string, LabelRule>();
    const universal = pattern !== undefined && atom.labelRules.some((rule) => rule.matcher.kind === "all");
    if (universal) {
      const matcher = { kind: "all" } as const;
      byMatcher.set(labelPatternSource(matcher), { matcher, value: pattern });
    }

    const remaining = universal ? undefined : pattern;
    for (const rule of atom.labelRules) {
      this.budget.consume(span);
      const source = labelPatternSource(rule.matcher);
      const previous = byMatcher.get(source);
      if (previous === undefined) {
        byMatcher.set(source, rule);
      } else {
        this.budget.consume(span, (previous.bindings?.size ?? 0) + (rule.bindings?.size ?? 0));
        const bindings =
          previous.bindings && rule.bindings
            ? new Set([...previous.bindings, ...rule.bindings])
            : (previous.bindings ?? rule.bindings);

        byMatcher.set(source, {
          ...previous,
          value: this.meet(previous.value, rule.value, true),
          ...(bindings === undefined ? {} : { bindings }),
        });
      }
    }

    // CUE combines overlapping structural rules before applying their shared
    // definition closure. Closing distinct rules independently can lose fields.
    const structural = (value: Choice) =>
      this.context.closed.get(value) !== value && value.branches.some((branch) => branch.kind !== "scalar");
    const composite: LabelRule[] = [];
    for (const rule of byMatcher.values()) {
      if (!structural(rule.value)) {
        continue;
      }

      let overlaps = remaining !== undefined && structural(remaining);
      for (const previous of composite) {
        this.budget.consume(span);
        const domain = literalLabels(rule.matcher) ?? literalLabels(previous.matcher);
        overlaps ||=
          domain === undefined ||
          domain.some((label) => {
            const steps = labelSteps(rule.matcher) + labelSteps(previous.matcher);
            this.budget.consume(
              span,
              steps * (1 + Math.ceil(label.length / 32)) +
                labelRegexWork(rule.matcher, label) +
                labelRegexWork(previous.matcher, label),
            );

            return testLabel(rule.matcher, label) && testLabel(previous.matcher, label);
          });
        if (overlaps) {
          break;
        }
      }
      if (overlaps) {
        if (this.context.sharedComprehensionClosure) {
          return this.closeComprehensionPatterns([...byMatcher.values()], remaining, depth, span);
        }

        fail("unsupported", "Overlapping structural label patterns under recursive closure are unsupported", span);
      }

      composite.push(rule);
    }

    return {
      pattern: remaining && this.close(remaining, depth + 1),
      labelRules: [...byMatcher.values()].map((rule) => ({ ...rule, value: this.close(rule.value, depth + 1) })),
    };
  }

  private closeComprehensionPatterns(
    rules: readonly LabelRule[],
    universal: Choice | undefined,
    depth: number,
    span: Span,
  ): Patterns {
    const catchAll = rules.find((rule) => rule.matcher.kind === "all");
    const base = universal ?? catchAll?.value;
    const selective = rules.filter((rule) => rule.matcher.kind !== "all");
    const combinations = 2 ** selective.length;
    if (combinations > limits.alternatives) {
      fail("limit", "CUE comprehension destination exceeds the label partition limit", span);
    }

    const matchers = selective.map((rule) => rule.matcher);
    const closed: LabelRule[] = [];
    for (let index = 0; index < combinations; index++) {
      if (index === 0 && base === undefined) continue;

      this.budget.consume(span, 1 + selective.length);
      const included = selective.map((_, position) => (index & (1 << position)) !== 0);
      const matcher = labelPartition(matchers, included, span, (at, units) => {
        this.budget.consume(at, units);
      });
      if (matcher === undefined) continue;

      let value = base;
      this.budget.consume(span, catchAll?.bindings?.size ?? 0);
      const bindings = new Set(catchAll?.bindings);
      for (const [position, rule] of selective.entries()) {
        if (included[position] !== true) continue;

        value = value === undefined ? rule.value : this.meet(value, rule.value, true);
        this.budget.consume(span, rule.bindings?.size ?? 0);
        for (const binding of rule.bindings ?? []) bindings.add(binding);
      }

      // Unify the constraints for a key while their structures still share recursive closure.
      closed.push({
        matcher,
        value: this.close(present(value), depth + 1),
        ...(bindings.size === 0 ? {} : { bindings }),
      });
    }

    return {
      pattern: base === undefined ? undefined : choice({ kind: "scalar", type: "any", sources: base.sources }),
      labelRules: closed,
    };
  }

  private uniquenessNeedsSharedClosure(value: Choice, depth: number): boolean {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) fail("limit", "CUE closure nesting limit exceeded", span);

    const nested = (child: Choice) => this.uniquenessNeedsSharedClosure(child, depth + 1);
    for (const atom of value.branches) {
      this.budget.consume(span);
      if (atom.kind === "list") {
        if (atom.uniqueItems === true && atom.prefix.some((item) => this.containsStruct(item, false, depth + 1))) {
          const result = authoredUniqueness(atom, (units) => {
            this.budget.consume(span, units);
            return true;
          });
          if (result.kind === "duplicate" && result.concrete) return true;
        }

        if (atom.prefix.some(nested) || (atom.rest !== undefined && nested(atom.rest))) return true;
      }

      if (atom.kind === "struct") {
        for (const field of atom.fields.values()) {
          if (nested(field.value)) return true;
        }

        if (atom.pattern !== undefined && nested(atom.pattern)) return true;

        for (const rule of atom.labelRules ?? []) {
          if (nested(rule.value)) return true;
        }
      }
    }

    return false;
  }

  private close(value: Choice, depth: number): Choice {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      fail("limit", "CUE closure nesting limit exceeded", span);
    }

    // A close() conjunct at the definition root stops inherited closure here.
    // Its nested occurrences still inherit closure from an enclosing definition.
    if (depth === 0 && this.context.shallowClosed.has(value)) {
      return value;
    }

    if (depth === 0 && this.context.shallowAfterMaterialization.has(value)) {
      if (value.branches.length === 0) return value;

      const atom = value.branches[0];
      if (value.branches.length !== 1 || atom?.kind !== "struct") {
        fail("unsupported", "Closing a definition with materialized alternatives needs branch-local evaluation", span);
      }

      const result = this.structOperand(closeLabels(atom));
      this.context.shallowClosed.add(result);
      return result;
    }

    this.checkSliceClosure(value, depth);
    const existing = this.context.closed.get(value);
    if (existing) {
      return existing;
    }

    if (this.context.hasUniqueItems && value.branches.length > 1 && this.uniquenessNeedsSharedClosure(value, depth)) {
      fail("unsupported", "A uniqueness comparison of open structs in a CUE disjunction requires shared closure", span);
    }

    const mapped = new Map<Atom, Atom>();
    let inheritedClosure = false;
    for (const atom of value.branches) {
      let closed: Atom = atom;
      if (atom.kind === "struct") {
        closed = this.closeStructAtom(atom, depth);
      }

      // A list constraint supplies its own list value and keeps inherited closure off the elements.
      if (atom.kind === "list" && inheritsListClosure(atom)) {
        const prefix = atom.prefix.map((item) => this.close(item, depth + 1));
        const rest = atom.rest && this.close(atom.rest, depth + 1);
        closed = { ...atom, prefix, rest };
      }

      if (
        atom.kind === "list" &&
        atom.uniqueItems === true &&
        atom.prefix.some((item) => item.branches.some((branch) => branch.kind !== "scalar"))
      ) {
        const result = authoredUniqueness(atom, (units) => {
          this.budget.consume(span, units);
          return true;
        });
        if (result.kind === "duplicate" && result.concrete && result.stability !== keyStability.fixedScalar) {
          fail("unsupported", "Uniqueness of composite duplicates in a definition requires deferred closure", span);
        }
      }

      mapped.set(atom, closed);
      inheritedClosure ||= atom !== closed;
    }
    const { importClosure, structuralProductHistory, structuralAlternativePlan, ...base } = value;
    const result: Choice = {
      ...replaceBranches(base, [...mapped.values()], mapped, this.budget),
      ...(importClosure !== undefined && importClosure !== "shallow" ? { importClosure } : {}),
      ...(structuralProductHistory === undefined
        ? {}
        : { structuralProductHistory: this.close(structuralProductHistory, depth) }),
      ...(structuralAlternativePlan === undefined ? {} : {
        structuralAlternativePlan: {
          ...structuralAlternativePlan,
          alternatives: structuralAlternativePlan.alternatives.map((alternative) => ({
            ...alternative, value: this.close(alternative.value, depth),
          })),
        },
      }),
    };
    if (this.context.closedConjunctions.has(value)) {
      this.context.closedConjunctions.add(result);
    }

    this.context.closed.set(value, result);
    this.context.closed.set(result, result);
    if (inheritedClosure) this.context.beforeInheritedClosure.set(result, value);

    return result;
  }

  private plainComprehensionDestination(value: Choice, depth: number, bindings?: ReadonlySet<symbol>): boolean {
    const span = present(value.sources[0]);
    this.budget.consume(span, 1 + value.branches.length);
    if (depth > limits.depth) fail("limit", "CUE comprehension destination exceeds the nesting limit", span);

    if (
      value.groupedDefaultMarks === true ||
      value.unresolvedDefaults === true ||
      value.conjoinedDefaults !== undefined
    ) {
      return false;
    }

    if (value.branches.every((branch) => branch.kind === "scalar")) {
      return value.branches.every((branch) => {
        if (branch.labelTerms === undefined) return true;

        if (bindings === undefined || value.branches.length !== 1) return false;

        for (const term of branch.labelTerms) {
          this.budget.consume(span);
          if (typeof term === "symbol") {
            if (!bindings.has(term)) return false;
          } else {
            this.budget.consume(span, term.length);
            if (term.some((part) => typeof part === "symbol" && !bindings.has(part))) return false;
          }
        }

        return true;
      });
    }

    const atom = value.branches[0];
    if (value.branches.length !== 1 || !atom) return false;

    const plain = (child: Choice) => this.plainComprehensionDestination(child, depth + 1, bindings);
    if (atom.kind === "list") {
      return (
        inheritsListClosure(atom) &&
        !hasListTests(atom) &&
        atom.sliceOrigin === undefined &&
        atom.prefix.every(plain) &&
        (atom.rest === undefined || plain(atom.rest))
      );
    }

    if (
      atom.kind !== "struct" ||
      atom.definitions !== undefined ||
      atom.lexicalScopes !== undefined ||
      atom.conditionalGuards !== undefined ||
      atom.deferredConditionalFields === true
    ) {
      return false;
    }

    for (const field of atom.fields.values()) {
      if (field.references !== undefined || field.defaultedGuard !== undefined || !plain(field.value)) return false;
    }

    for (const rule of atom.labelRules ?? []) {
      if (rule.bindings === undefined) {
        if (!plain(rule.value)) return false;
      } else {
        this.budget.consume(span, rule.bindings.size + (bindings?.size ?? 0));
        const visible = bindings === undefined ? rule.bindings : new Set([...bindings, ...rule.bindings]);
        if (!this.plainComprehensionDestination(rule.value, depth + 1, visible)) return false;
      }
    }

    return atom.pattern === undefined || plain(atom.pattern);
  }

  private sharedComprehension(field: FieldValue, depth: number): FieldValue | undefined {
    const references = field.references;
    const first = references?.[0];
    if (first?.operation !== "comprehension" || first.closed === true) return undefined;

    if (references?.length === 1 && !this.containsStruct(field.value, false)) return undefined;

    const steps: ComprehensionReference["plan"]["steps"][number][] = [];
    for (const reference of present(references)) {
      this.budget.consume(reference.span);
      if (
        reference.operation !== "comprehension" || reference.closed === true ||
        reference.plan.shape !== first.plan.shape
      ) {
        return undefined;
      }

      this.budget.consume(reference.span, reference.plan.steps.length);
      for (const step of reference.plan.steps) steps.push(step);
    }

    if (!this.plainComprehensionDestination(field.value, depth)) return undefined;

    // Only the generated shapes and this authored destination share inherited
    // closure. Subsequent data must satisfy the result without adding labels.
    return {
      ...field,
      value: choice({ kind: "scalar", type: "any", sources: field.value.sources }),
      references: [{
        ...first,
        closed: true as const,
        destination: field.value,
        plan: { shape: first.plan.shape, steps },
      }],
    };
  }

  private closeStructAtom(atom: Struct, depth: number): Struct {
    const fields = new Map<string, FieldValue>();
    for (const [name, field] of atom.fields) {
      const shared = this.sharedComprehension(field, depth + 1);
      if (shared !== undefined) {
        fields.set(name, shared);
        continue;
      }

      const references = field.references?.some((reference) => reference.operation === "comprehension") === true
        ? field.references.map((reference): FieldReference =>
          reference.operation === "comprehension" ? { ...reference, closed: true as const } : reference,
        )
        : field.references;
      fields.set(name, this.markClosedAliasDestination({
        ...field,
        value: this.close(field.value, depth + 1),
        ...(references === undefined ? {} : { references }),
      }));
    }
    const patterns = this.closePatterns(atom, depth);
    let definitions = atom.definitions;
    if (definitions) {
      this.budget.consume(present(atom.sources[0]), definitions.size);
      let updated: Map<string, Choice> | undefined;
      for (const [key, value] of definitions) {
        if (!isHiddenFieldKey(key)) continue;

        const closed = this.close(value, depth + 1);
        if (closed === value) continue;

        if (liveNestedDefinitions.has(value)) liveNestedDefinitions.add(closed);

        if (capturedNestedDefinitions.has(value)) capturedNestedDefinitions.add(closed);

        updated ??= new Map(definitions);
        updated.set(key, closed);
      }

      definitions = updated ?? definitions;
    }

    const result = closeLabels({
      ...atom,
      fields,
      ...patterns,
      recursivelyClosed: true,
      ...(definitions ? { definitions, recursivelyScopedDefinitions: new Set(definitions.keys()) } : {}),
    });
    this.context.recursiveClosure.add(result);
    if (this.context.composedPatternClosure.has(atom)) {
      this.context.composedPatternClosure.add(result);
    }

    return result;
  }

  private arithmeticValue(expr: Expr, scope: Scope): ArithmeticValue | undefined {
    if (expr.kind === "sign") {
      this.budget.consume(expr.span);
      const value = this.arithmeticValue(expr.value, scope);
      if (typeof value !== "object" || value instanceof CueBytes) return undefined;

      return expr.op === "-" ? negate(value) : value;
    }

    if (expr.kind === "integerArithmetic") {
      this.budget.consume(expr.span);
      if (this.findLexicalScope(scope, expr.op, expr.span)) {
        fail("unsupported", `Cannot call a field that shadows the ${expr.op} builtin`, expr.span);
      }

      const left = this.arithmeticValue(expr.left, scope);
      const right = this.arithmeticValue(expr.right, scope);
      return applyArithmetic(expr.op, left, right, expr.span, this.budget);
    }

    if (expr.kind !== "arithmetic") {
      return arithmeticOperand(this.literalOperand(expr, scope, "arithmetic operand"));
    }

    let left = this.arithmeticValue(expr.first, scope);
    for (const { op, value, span } of expr.terms) {
      this.budget.consume(span);
      const right = this.arithmeticValue(value, scope);
      left = applyArithmetic(op, left, right, span, this.budget);
    }

    return left;
  }

  private interpolate(
    expr: Extract<Expr, { kind: "interpolation" }>,
    scope: Scope,
    resolved?: ReadonlyMap<Expr, Choice>,
  ): Choice {
    const sources = [expr.span];
    const literal = renderInterpolation(
      expr.parts,
      (part) => {
        if (typeof part === "string") return part;

        const operand = this.literalOperand(part, scope, "interpolation operand", resolved?.get(part));
        if (
          this.letEvaluation &&
          operand?.type === "float" &&
          this.containsDeferredValues(
            this.markDerivedNumberSpelling(choice(operand), part, scope),
            this.letEvaluation.readsAuthoredNumber ? "authored" : "derived",
          )
        ) {
          fail("unsupported", "A CUE let interpolation needs deferred numeric spelling resolution", part.span);
        }

        const text = literalInterpolation(operand, part.span);
        if (text === undefined) sources.push(part.span);

        return text;
      },
      expr.span,
      this.budget,
    );

    return literal === undefined
      ? { branches: [], sources }
      : choice({ kind: "scalar", type: "string", literal, sources });
  }

  private presentOperands(value: Choice, span: Span): readonly Atom[] {
    return presentOperandBranches(value, (units) => {
      this.budget.consume(span, units);
    });
  }

  private negation(expr: Expr, scope: Scope): boolean | undefined {
    const branches = this.presentOperands(this.operandValue(expr, scope), expr.span);
    let boolean: boolean | undefined;
    let nonBoolean = false;
    for (const branch of branches) {
      this.budget.consume(expr.span);
      if (branch.kind !== "scalar" || (branch.type !== "bool" && branch.type !== "any")) {
        nonBoolean = true;
        continue;
      }

      if (typeof branch.literal !== "boolean" || (boolean !== undefined && boolean !== branch.literal)) {
        fail("unsupported", "CUE negation requires a single concrete boolean", expr.span);
      }

      boolean = branch.literal;
    }

    if (boolean !== undefined && nonBoolean) {
      fail("unsupported", "CUE negation requires a single concrete boolean", expr.span);
    }

    return boolean === undefined ? undefined : !boolean;
  }

  private logical(expr: Expr & { kind: "logicalAnd" | "logicalOr" }, scope: Scope): boolean | undefined {
    const first = present(expr.values[0]);
    const operand = concreteOperand(this.operandValue(first, scope), this.budget, first.span);
    let result = booleanValue(operand?.kind === "scalar" ? operand.literal : undefined);
    for (let index = 1; index < expr.values.length; index++) {
      const item = present(expr.values[index]);
      // The default evaluator in CUE v0.17 requires a concrete right operand even when its type is unused.
      const right = concreteOperand(this.operandValue(item, scope), this.budget, item.span);
      result = combineLogical(expr.kind, result, right?.kind === "scalar" ? right.literal : right);
    }

    return result;
  }

  private iterationSource(expr: Expr, scope: Scope): Choice {
    if (expr.kind === "reference" && expr.selectors === undefined && !isScopedName(expr.name)) {
      const origin = this.lexicalScope(scope, expr.name, expr.span);
      if (
        origin !== this.root &&
        origin.locals?.has(expr.name) !== true &&
        this.visibleLet(origin, expr.name, expr.span) === undefined
      ) {
        const field = this.field(origin, expr.name, expr.span);
        if (field.presence === "regular" && field.references === undefined && this.fixedProjection(field.value)) {
          return this.readLocalOperand(field.value);
        }

        fail("unsupported", "A local CUE comprehension source must be fixed before iteration", expr.span);
      }
    }

    return this.operandValue(expr, scope);
  }

  private comprehension(
    node: Comprehension,
    scope: Scope,
    closed: boolean,
    yieldValue: (body: Expr, scope: Scope) => boolean,
    index = 0,
  ): boolean {
    const clause = node.clauses[index];
    this.budget.consume(clause?.span ?? node.body.span);
    if (!clause) {
      return yieldValue(node.body, scope);
    }

    return this.resolve(clause, "comprehension clause", clause.span, () => {
      if (clause.kind === "if") {
        const guard = this.literalOperand(clause.condition, scope, "comprehension guard");
        if (typeof guard?.literal !== "boolean") {
          return false;
        }

        return !guard.literal || this.comprehension(node, scope, closed, yieldValue, index + 1);
      }

      if (clause.kind === "let") {
        let value: Choice | undefined;
        const locals = new Map([[clause.name, () => (value ??= this.expr(clause.value, closed, scope))]]);
        return this.comprehension(node, { ...fieldScope([], closed, scope), locals }, closed, yieldValue, index + 1);
      }

      const sourceValue = this.iterationSource(clause.source, scope);
      const candidates = this.presentOperands(sourceValue, clause.source.span);
      const source = candidates[0];
      if (candidates.length > 1 || (source?.kind === "scalar" && !("literal" in source))) {
        fail("unsupported", "A CUE comprehension source requires one resolved list or struct", clause.source.span);
      }

      if (!source || source.kind === "scalar") {
        return false;
      }

      const emit = (key: string | number, value: Choice) => {
        this.budget.consume(clause.span);
        const locals = new Map<string, () => Choice>();
        if (clause.key !== undefined && clause.key !== "_") {
          const literal = choice({
            kind: "scalar",
            type: typeof key === "number" ? "int" : "string",
            literal: key,
            sources: [clause.span],
          });
          locals.set(clause.key, () => literal);
        }

        if (clause.name !== "_") {
          const binding = sourceValue.foldMayDefer ? this.markFoldMaterialization(value) : value;
          locals.set(clause.name, () => binding);
        }

        return this.comprehension(node, { ...fieldScope([], closed, scope), locals }, closed, yieldValue, index + 1);
      };
      if (source.kind === "list") {
        if (source.lengthBounds?.withoutShape === true) return false;

        if (violatesPresentListLength(source)) {
          fail("unsupported", "Iterating an invalid CUE list length requires deferred evaluation", clause.source.span);
        }

        return source.prefix.every((value, position) => emit(position, value));
      }

      if (source.kind === "recursive" || source.authoredFieldOrder !== true) {
        fail("unsupported", "CUE struct iteration requires a directly authored field order", clause.source.span);
      }

      for (const [key, field] of source.fields) {
        this.budget.consume(clause.span, 1 + Math.ceil(key.length / 32));
        if (field.presence === "optional") {
          continue;
        }

        if (field.references !== undefined) {
          fail("unsupported", "A CUE comprehension field requires deferred resolution", clause.source.span);
        }

        if (field.presence === "required" || !emit(key, field.value)) {
          return false;
        }
      }

      return true;
    });
  }

  private conjunction(expressions: readonly Expr[], evaluateOperand: (operand: Expr) => Choice): Choice {
    const conjuncts = this.conjuncts(expressions);
    let orders: Struct["fields"][] | undefined;
    const shallowClosed = this.context.shallowClosed;
    let knownOrder = true;
    function* values() {
      for (const operand of conjuncts) {
        const value = evaluateOperand(operand);
        if (knownOrder) {
          const atom = value.branches[0];
          if (
            (operand.kind === "struct" ||
              (operand.kind === "reference" && operand.selectors === undefined && !shallowClosed.has(value))) &&
            value.branches.length === 1 &&
            atom?.kind === "struct" &&
            atom.authoredFieldOrder === true &&
            atom.definitions === undefined
          ) {
            (orders ??= []).push(atom.fields);
          } else {
            knownOrder = false;
          }
        }
        yield value;
      }
    }

    const result = this.foldConjunction(values());
    const atom = result.branches[0];
    if (knownOrder && orders !== undefined && result.branches.length === 1 && atom?.kind === "struct") {
      this.context.marshalFieldOrders.set(atom, orders);
    }

    return result;
  }

  private foldConjunction(values: Iterable<Choice>): Choice {
    let result: Choice | undefined;
    let needsClosure = false;
    let rejectedValidatorFields: ReadonlySet<string> | undefined;
    for (const value of values) {
      this.budget.consume(present(value.sources[0]));
      needsClosure ||= value.branches.some((atom) => atom.kind === "struct" && atom.closed);
      const next = value.branches[0];
      if (rejectedValidatorFields !== undefined && next?.kind === "struct" && value.branches.length === 1) {
        for (const key of rejectedValidatorFields) {
          this.budget.consume(present(value.sources[0]));
          if (next.fields.get(key)?.references?.some(
            (reference) => reference.operation === "scalarCall" && reference.plan.validator !== undefined,
          ) === true) {
            fail("unsupported", "A later CUE string validator needs to revisit a rejected struct conjunct", present(value.sources[0]));
          }
        }
      }

      const prior = result?.branches[0];
      const previous = result;
      result = result ? this.meet(result, value) : value;
      if (
        result.branches.length === 0 &&
        previous?.branches.length === 1 && prior?.kind === "struct" &&
        value.branches.length === 1 && next?.kind === "struct"
      ) {
        rejectedValidatorFields = this.fixedStringValidatorOverlaps(prior, next);
      }
    }

    const choice = present(result);
    if (!needsClosure) {
      return choice;
    }

    const combined: Choice = { ...choice, importClosure: "merged" };
    if (this.context.structOperands.has(choice)) {
      this.context.structOperands.add(combined);
    }

    if (this.context.shallowClosed.has(choice)) {
      this.context.shallowClosed.add(combined);
    }
    if (this.context.closeDisjunctions.has(choice)) {
      this.context.closeDisjunctions.add(combined);
    }
    if (this.context.shallowAfterMaterialization.has(choice)) {
      this.context.shallowAfterMaterialization.add(combined);
    }

    this.context.hasShallowDefinitionsOrClosedConjunctions = true;
    this.context.closedConjunctions.add(combined);
    return combined;
  }

  private fixedStringValidatorOverlaps(left: Struct, right: Struct): ReadonlySet<string> | undefined {
    let found: Set<string> | undefined;
    const span = present(left.sources[0]);
    const hasTest = (field: FieldValue): boolean => field.value.branches.some((atom) => {
      const tests = atom.kind === "scalar" ? atom.stringTests : undefined;
      this.budget.consume(span, 1 + (tests?.length ?? 0));

      return tests?.some((test) => "count" in test || "text" in test) === true;
    });
    for (const [name, field] of left.fields) {
      this.budget.consume(span);
      const other = right.fields.get(name);
      if (other !== undefined && (hasTest(field) || hasTest(other))) (found ??= new Set()).add(name);
    }

    return found;
  }

  private embeddingValue(expr: Expr, scope: Scope, receivingStruct: boolean): Choice {
    if (receivingStruct && expr.kind === "and") {
      return this.conjunction(expr.values, (operand) => {
        const value = this.expr(operand, scope.closed, scope);
        if (
          this.context.closedConjunctions.has(value) ||
          value.branches.some((atom) => atom.kind === "struct" && atom.closed)
        ) {
          fail("unsupported", "A closed CUE embedding inside a conjunctive body requires shared closure", operand.span);
        }

        return value;
      });
    }

    const value = this.expr(expr, scope.closed, scope);
    if (receivingStruct && this.context.closedConjunctions.has(value)) {
      fail("unsupported", "A closed CUE embedding inside a conjunctive body requires shared closure", expr.span);
    }

    const atom = value.branches[0];
    if (this.context.shallowDefinitions.has(value) && value.branches.length === 1 && atom?.kind === "struct") {
      const embedded = choice(this.closeStructAtom(atom, 0));
      this.shallowEmbeddingValues.add(embedded);
      return embedded;
    }

    return value;
  }

  private marshalOperand(expr: Expr, scope: Scope): Choice {
    if (expr.kind === "and") {
      this.budget.consume(expr.span);
      return this.conjunction(expr.values, (operand) => this.marshalOperand(operand, scope));
    }

    if (expr.kind === "list") {
      this.budget.consume(expr.span);
      return this.listValue(expr, scope.closed, scope, (item) => this.marshalOperand(item, scope));
    }

    return this.operandValue(expr, scope, true);
  }

  private listValue(
    expr: Extract<Expr, { kind: "list" }>,
    closed: boolean,
    scope: Scope,
    readItem: (item: Expr) => Choice,
  ): Choice {
    return choice({
      kind: "list",
      sources: [expr.span],
      prefix: expr.prefix.map(readItem),
      rest: expr.rest ? this.expr(expr.rest, closed, scope) : undefined,
    });
  }

  private standardCall(expr: Extract<Expr, { kind: "call" }>, scope: Scope): Choice {
    const { callee, span } = expr;
    if (
      callee.kind !== "reference" ||
      callee.selectors?.length !== 1 ||
      this.lexicalScope(scope, callee.name, callee.span) !== this.importScope
    ) {
      fail("unsupported", "Expected a qualified CUE standard-library call", span);
    }

    const binding = present(this.imports.get(callee.span.file)?.get(callee.name));
    if (!("standard" in binding)) {
      fail("unsupported", "Only CUE standard-library functions are callable", callee.span);
    }

    const selector = this.resolveSelector(present(callee.selectors[0]), scope);
    const member = this.selectorField(selector);
    if (!member) {
      fail("unsupported", "A CUE standard-library call needs a named function", selector.span);
    }

    if (binding.standard === "list") {
      if (member.name === "MatchN") {
        const argumentsAsChoices = expr.arguments.map((argument) => {
          this.checkListCallOperand(argument);
          return this.operandValue(argument, scope);
        });
        const result = callMatchN(argumentsAsChoices, span, this.budget);
        return result.branches[0]?.kind === "list" ? this.markFoldMaterialization(result) : result;
      }

      const values = expr.arguments.map((argument) => {
        this.checkListCallOperand(argument);
        return builtinOperand(this.operandValue(argument, scope), this.budget, argument.span, member.name === "Range");
      });
      const result = callList(member.name, values, span, this.budget);
      if (member.name === "UniqueItems" && expr.arguments.length === 0) this.context.hasUniqueItems = true;

      return result.branches[0]?.kind === "list" ? this.markFoldMaterialization(result) : result;
    }

    if (binding.standard === "time") {
      const values = expr.arguments.map((argument) => this.operandValue(argument, scope, true));
      return callTime(member.name, values, span, this.budget);
    }

    if (binding.standard === "encoding/json") {
      if (member.name === "Validate") {
        if (expr.arguments.length !== 1 && expr.arguments.length !== 2) return { branches: [], sources: [span] };

        const argument = present(expr.arguments.at(-1));
        const schema = this.operandValue(argument, scope, true);
        const deferred = this.containsDeferredValues(schema) || this.context.hasConditionalFields;
        const beforeData = deferred ? checkJsonSchemaBeforeData(schema, span, this.budget, argument.kind === "reference") : undefined;
        if (beforeData === "conflict") return { branches: [], sources: [span] };

        const test = {
          kind: "jsonSchema" as const,
          schema,
          span,
          deferred,
          ...(beforeData === "unsupported" ? { needsBranchCheck: true as const } : {}),
        };
        if (expr.arguments.length === 1) {
          return choice({ kind: "scalar", type: "string", stringTests: [test], sources: [span] });
        }

        const text = present(expr.arguments[0]);
        const data = builtinOperand(this.operandValue(text, scope, true), this.budget, text.span);
        return validateJson(data, test, this.budget);
      }

      if (member.name === "Marshal" || member.name === "MarshalStream") {
        if (expr.arguments.length !== 1) return { branches: [], sources: [span] };

        const argument = present(expr.arguments[0]);
        const value = this.marshalOperand(argument, scope);
        return marshalJson(
          value,
          member.name === "MarshalStream",
          this.containsDeferredValues(value),
          this.budget,
          span,
          this.context.marshalFieldOrders,
        );
      }

      const values = expr.arguments.map((argument) =>
        builtinOperand(this.operandValue(argument, scope, true), this.budget, argument.span),
      );
      return callJson(member.name, values, span, this.budget, (document) => this.expr(document, false, scope));
    }

    const values = expr.arguments.map((argument, index) => {
      // Join needs a materialized list. Direct and() produces an incomplete list operand in v0.17.
      const materializeAnd = member.name !== "Join" || index !== 0;
      const value = this.operandValue(argument, scope, materializeAnd);
      return builtinOperand(value, this.budget, argument.span);
    });
    return callStrings(member.name, values, span, this.budget);
  }

  private checkListCallOperand(argument: Expr): void {
    this.budget.consume(argument.span);
    if (directAnd(argument)) {
      fail("unsupported", "A CUE list call with a direct and() operand requires deferred evaluation", argument.span);
    }

    if (argument.kind === "list" || argument.kind === "comprehensionList") {
      for (const item of argument.prefix) {
        if (item.kind !== "comprehension") this.checkListCallOperand(item);
      }
    }
  }

  private builtinShadowed(expr: BuiltinCall, scope: Scope): boolean {
    return expr.predeclared !== true && this.findLexicalScope(scope, expr.name, expr.span) !== undefined;
  }

  private builtinArgument(name: BuiltinCall["name"], argument: Expr, scope: Scope, span: Span): Choice {
    if (argument.kind === "reference" && argument.selectors === undefined && !isScopedName(argument.name)) {
      const origin = this.lexicalScope(scope, argument.name, argument.span);
      if (origin.labelBinding?.name === argument.name) {
        fail("unsupported", `A CUE ${name} call on a label binding is unsupported`, argument.span);
      }

      if (
        origin !== this.root &&
        origin !== this.importScope &&
        origin.locals?.has(argument.name) !== true &&
        this.visibleLet(origin, argument.name, argument.span) === undefined
      ) {
        const { presence, references, value } = this.field(origin, argument.name, argument.span);
        if (presence === "regular" && references === undefined) {
          if (value.branches.length === 0) {
            return value;
          }

          const source = value.branches[0];
          const fixed = name === "len" ? fixedLength(source, span, this.budget) : this.fixedProjection(value);
          if (value.branches.length === 1 && fixed) {
            return this.readLocalOperand(value);
          }
        }

        fail("unsupported", `A CUE ${name} call on a live field requires deferred evaluation`, span);
      }
    }

    return this.operandValue(argument, scope);
  }

  private builtin(expr: BuiltinCall, scope: Scope): Choice {
    const { span, name } = expr;
    const argument = expr.arguments[0];
    const bottom: Choice = { branches: [], sources: [span] };
    if (!argument || expr.arguments.length !== 1 || this.builtinShadowed(expr, scope)) {
      for (const operand of expr.arguments) {
        checkNames(operand, (name, at) => this.findLexicalScope(scope, name, at) !== undefined, this.budget);
      }

      return bottom;
    }

    const probed = this.staticLengthArguments?.get(expr);
    const binding = probed?.scope === scope ? probed.value : this.builtinArgument(name, argument, scope, span);
    const value =
      name === "len" &&
      argument.kind === "reference" &&
      isDefinitionName(argument.name) &&
      argument.selectors === undefined
        ? activateConditionalDefaults(binding, this.budget)
        : binding;
    const source = builtinOperand(value, this.budget, span);
    if (name === "len") {
      return builtinLength(source, span, this.budget);
    }

    if (source?.kind !== "list" || source.lengthBounds?.withoutShape === true) {
      return bottom;
    }

    const first = source.prefix[0];
    if (name === "and") {
      if (!first) {
        return choice({ kind: "scalar", type: "any", sources: [span] });
      }

      const result = source.prefix.length === 1 ? first : this.foldConjunction(source.prefix);
      if (
        binding.foldMayDefer &&
        result.branches.length === 0 &&
        incompatibleElementKinds(source.prefix, span, this.budget)
      ) {
        fail(
          "unsupported",
          "A CUE and() fold with conflicting kinds in a computed list requires deferred evaluation",
          span,
        );
      }

      return result;
    }

    return this.combineAlternatives(
      source.prefix.map((value) => ({ value, marked: false, span })),
      false,
      [span],
    );
  }

  private *disjuncts(expressions: readonly Expr[], closed: boolean, scope: Scope): Generator<Alternative> {
    for (const operand of expressions) {
      const marked = operand.kind === "default";
      yield { marked, span: operand.span, value: this.expr(marked ? operand.value : operand, closed, scope) };
    }
  }

  private finiteFields(expr: StructExpr, closed: boolean, scope: Scope, owner?: Binding): Choice | undefined {
    const predicates = new Map<
      Declaration,
      {
        clause: Extract<ComprehensionClause, { kind: "if" }>;
        predicate: NonNullable<ReturnType<typeof conditionalGuard>>;
      }
    >();
    const names = new Set<string>();
    const labelSources = new Set<string>();
    const labels = new Map<DynamicFieldDecl, FiniteLabel>();
    const patterns: PatternDecl[] = [];
    for (const declaration of expr.declarations) {
      this.budget.consume(declaration.span);
      if (declaration.kind === "field" || declaration.kind === "ellipsis") continue;

      if (declaration.kind === "pattern") {
        patterns.push(declaration);
        continue;
      }

      if (declaration.kind === "dynamicField") {
        const label = finiteLabel(declaration.label, this.budget);
        if (label === undefined) return undefined;

        for (const name of label.names) {
          names.add(name);
          labelSources.add(name);
        }

        labels.set(declaration, label);
        continue;
      }

      if (declaration.kind !== "comprehension" || declaration.clauses.length !== 1) return undefined;

      const clause = declaration.clauses[0];
      if (clause?.kind !== "if") return undefined;

      const predicate = conditionalGuard(clause.condition, this.budget);
      if (predicate === undefined) return undefined;

      for (const name of predicate.names) names.add(name);

      predicates.set(declaration, { clause, predicate });
    }

    if (names.size === 0 || (labelSources.size === 0 && patterns.length > 0)) return undefined;

    // The source domain must remain independent of the generated fields and patterns.
    for (const declaration of patterns) {
      const matcher = compileLabelPattern(declaration.label, (span, units) => {
        this.budget.consume(span, units);
      });
      if (matcher.kind === "none") return undefined;

      for (const name of names) {
        this.budget.consume(
          declaration.span,
          labelSteps(matcher) * (1 + Math.ceil(name.length / 32)) + labelRegexWork(matcher, name),
        );
        if (testLabel(matcher, name)) return undefined;
      }
    }

    for (const node of predicates.keys()) {
      if (
        node.kind !== "comprehension" ||
        node.body.kind !== "struct" ||
        node.body.declarations.some(
          (member) => member.kind !== "ellipsis" && (member.kind !== "field" || names.has(member.name)),
        )
      ) {
        return undefined;
      }
    }

    const guards = new Map<string, ConditionalGuard>();
    const fields = new Map<Declaration, string>();
    const declared = new Set<string>();
    type Literal = Extract<Expr, { kind: "literal" }>;
    let selections: ReadonlyMap<string, Literal>[] = [new Map()];
    for (const field of expr.declarations) {
      this.budget.consume(field.span);
      if (field.kind !== "field" || !names.has(field.name)) continue;

      if (declared.has(field.name) || field.quoted || field.presence === "optional") return undefined;

      declared.add(field.name);

      const labelSource = labelSources.has(field.name);
      const definition = labelSource && field.value.kind === "reference" && isDefinitionName(field.value.name) &&
        field.value.selectors === undefined
        ? this.expr(field.value, closed, scope)
        : undefined;
      const variants = definition === undefined
        ? conditionalDomain(field.value, this.budget)
        : stringLabelDomain(definition, this.budget);
      if (
        variants === undefined ||
        (labelSource && variants.some((variant) => typeof variant.value !== "string"))
      ) {
        return undefined;
      }

      if (selections.length * variants.length > limits.alternatives) {
        fail("limit", "Too many CUE conditional field alternatives", field.span);
      }

      const domain = definition ?? (field.value.kind === "primitive"
        ? {
            branches: variants.flatMap((variant) => this.expr(variant, closed, scope).branches),
            sources: [field.value.span],
          }
        : this.expr(field.value, closed, scope));
      if (domain.groupedDefaultMarks === true) {
        fail("unsupported", "Grouped defaults in a CUE conditional guard need branch-local evaluation", field.value.span);
      }

      if (variants.length > 1 || field.presence === "required") {
        guards.set(field.name, { domain, regular: field.presence === "regular" });
        fields.set(field, field.name);
      }

      selections = selections.flatMap((selection) => variants.map((variant) => {
        this.budget.consume(variant.span, selection.size + 1);

        return new Map(selection).set(field.name, variant);
      }));
    }

    if (declared.size !== names.size || guards.size === 0) return undefined;

    const branches: Alternative[] = [];
    for (const selection of selections) {
      const values = new Map<string, Scalar>();
      for (const [name, variant] of selection) values.set(name, variant.value);

      const conditions = new Map<Declaration, Expr>();
      for (const [node, { clause, predicate }] of predicates) {
        const result = predicate.test(values);
        if (result === undefined) return undefined;

        conditions.set(node, { kind: "literal", value: result, span: clause.condition.span });
      }

      const declarations = expr.declarations.map((declaration): Declaration => {
        this.budget.consume(declaration.span);
        const name = fields.get(declaration);
        if (name !== undefined && declaration.kind === "field") {
          // A synthetic branch narrows the guard but cannot supply its value as data.
          return { ...declaration, presence: "required", value: present(selection.get(name)) };
        }

        if (declaration.kind === "dynamicField") {
          const template = present(labels.get(declaration));
          const label = renderInterpolation(
            template.parts,
            (part) => {
              if (typeof part === "string") return part;

              const value = values.get(part.name);
              return typeof value === "string" ? value : undefined;
            },
            declaration.label.span,
            this.budget,
          );
          const resolved = present(label);
          if (names.has(resolved)) {
            fail("unsupported", "A dynamic label cannot change a field used to resolve labels", declaration.label.span);
          }

          return { ...declaration, label: { kind: "literal", value: resolved, span: declaration.label.span } };
        }

        const condition = conditions.get(declaration);
        if (declaration.kind !== "comprehension" || condition === undefined) return declaration;

        const clause = present(predicates.get(declaration)).clause;

        return { ...declaration, clauses: [{ ...clause, condition }] };
      });
      const branch: StructExpr = { ...expr, declarations };
      const value = this.structValue(branch, this.structScope(branch, scope, closed, owner), guards);
      branches.push({ marked: false, span: expr.span, value });
    }

    this.context.hasConditionalFields = true;

    // The finite product implements one authored struct. A close() call must
    // still distinguish this receiver from an authored structural disjunction.
    const value = this.combineAlternatives(branches, false, [expr.span]);
    this.context.closeDisjunctions.delete(value);
    this.context.structOperands.add(value);
    return value;
  }

  private orderedConditionalFields(expr: StructExpr, child: Scope, scope: Scope): Choice | undefined {
    const nodes = child.comprehensions?.declarations;
    if (
      nodes === undefined ||
      child.dynamic !== undefined ||
      child.embeddings?.declarations.some((declaration) => declaration.kind !== "embedding") === true ||
      child.patterns.length > 0 ||
      child.definitionGroups.size > 0 ||
      child.lets !== undefined
    ) {
      return undefined;
    }

    const tests: PartitionTest[] = [];
    const predicates = new Map<Comprehension, GuardPartition>();
    for (const node of nodes) {
      const clause = node.clauses[0];
      if (node.clauses.length !== 1 || clause?.kind !== "if" || node.body.kind !== "struct") return undefined;

      const predicate = partitionGuard(clause.condition, tests, this.budget);
      if (predicate === undefined) return undefined;

      predicates.set(node, predicate);
    }

    if (!tests.some((test) => test.kind === "ordered")) return undefined;

    const names = new Set<string>();
    for (const test of tests) {
      names.add(test.field.name);
      if (test.kind === "ordered" && test.bound.kind === "reference") names.add(test.bound.name);
    }

    for (const node of nodes) {
      if (
        node.body.kind !== "struct" ||
        node.body.declarations.some((member) => member.kind !== "field" || names.has(member.name))
      ) {
        return undefined;
      }

      checkComprehension(node, (name, span) => this.findLexicalScope(child, name, span) !== undefined, this.budget);
    }

    const fields = new Set<FieldDecl>();
    const families = new Map<string, "number" | "string" | "bool">();
    const guards = new Map<string, ConditionalGuard>();
    const family = (kind: string) => (kind === "int" || kind === "float" ? "number" : kind);
    for (const name of names) {
      const group = child.groups.get(name);
      const field = group?.[0];
      if (group?.length !== 1 || field === undefined || field.quoted || field.presence === "optional") return undefined;

      checkNames(
        field.value,
        (reference, span) => {
          if (this.findLexicalScope(child, reference, span) === undefined) return false;

          fail("unsupported", "An ordered CUE guard needs an independent scalar domain", span);
        },
        this.budget,
      );
      const domain = this.expr(field.value, child.closed, scope);
      const type = domain.branches[0];
      if (type?.kind !== "scalar") return undefined;

      const kind = family(type.type);
      if (
        (kind !== "number" && kind !== "string" && kind !== "bool") ||
        !domain.branches.every((atom) => atom.kind === "scalar" && family(atom.type) === kind)
      ) {
        return undefined;
      }

      const guard: ConditionalGuard = { domain, regular: field.presence === "regular", ordered: true };
      fields.add(field);
      families.set(name, kind);
      if (field.presence !== "regular" || domain.branches.length !== 1 || type.literal === undefined) {
        guards.set(name, guard);
      }
    }

    if (guards.size === 0) return undefined;

    for (const test of tests) {
      const left = families.get(test.field.name);
      if (test.kind === "boolean") {
        if (left !== "bool") return undefined;

        continue;
      }

      const { bound } = test;
      const literalFamily = bound.kind === "literal" && isNumeric(bound.value) ? "number" : "string";
      const right = bound.kind === "reference" ? families.get(bound.name) : literalFamily;
      if (left === "bool" || left !== right) return undefined;
    }

    const combinations = 2 ** tests.length;
    if (combinations > limits.alternatives) fail("limit", "Too many CUE conditional field alternatives", expr.span);

    const embedded = this.namedEmbeddings(child);
    if (embedded !== undefined) {
      if (embedded.remaining.length > 0) {
        fail("unsupported", "CUE ordered guards require resolved embedded constraints", expr.span);
      }

      for (const name of names) {
        this.budget.consume(expr.span);
        if (embedded.fields.has(name)) {
          fail("unsupported", "CUE ordered guards require fields independent of embedded constraints", expr.span);
        }
      }
    }

    const partitions = tests.map((test): PartitionTest => {
      // Keep the check on a live field when the other operand is already concrete.
      if (
        test.kind === "ordered" &&
        test.bound.kind === "reference" &&
        !guards.has(test.field.name) &&
        guards.has(test.bound.name)
      ) {
        return { ...test, field: test.bound, op: reverseBound[test.op], bound: test.field };
      }

      return test;
    });

    const branches: Alternative[] = [];
    for (let index = 0; index < combinations; index++) {
      const outcomes = tests.map((_, position) => (index & (1 << position)) === 0);
      const constraints = new Map<string, Expr[]>();
      for (const [position, test] of partitions.entries()) {
        const span = test.kind === "ordered" ? test.span : test.field.span;
        this.budget.consume(span);
        const active = outcomes[position] === true;
        const constraint: Expr =
          test.kind === "boolean"
            ? { kind: "literal", value: active, span }
            : { kind: "bound", op: active ? test.op : oppositeBound[test.op], value: test.bound, span };
        const list = constraints.get(test.field.name) ?? [];
        list.push(constraint);
        constraints.set(test.field.name, list);
      }

      const declarations = expr.declarations.map((declaration): Declaration => {
        this.budget.consume(declaration.span);
        if (declaration.kind === "field" && fields.has(declaration)) {
          const value: Expr = {
            kind: "and",
            values: [declaration.value, ...(constraints.get(declaration.name) ?? [])],
            span: declaration.value.span,
          };
          return { ...declaration, presence: guards.has(declaration.name) ? "required" : declaration.presence, value };
        }

        if (declaration.kind !== "comprehension") return declaration;

        const span = declaration.span;
        const condition: Expr = { kind: "literal", value: present(predicates.get(declaration))(outcomes), span };
        return { ...declaration, clauses: [{ kind: "if", condition, span }] };
      });
      const branch: StructExpr = { ...expr, declarations };
      const branchScope = this.structScope(branch, scope, child.closed, child.owner);
      if (embedded !== undefined) {
        // Named definitions resolve in their original scope, independently of the synthetic guards.
        present(branchScope.embeddings).value = embedded;
        present(branchScope.comprehensions).orderedPartition = true;
      }

      const value = this.structValue(branch, branchScope, guards);
      branches.push({ marked: false, span: expr.span, value });
    }

    this.context.hasConditionalFields = true;
    const value = this.combineAlternatives(branches, false, [expr.span]);
    this.context.closeDisjunctions.delete(value);
    this.context.structOperands.add(value);

    return value;
  }

  private structValue(expr: StructExpr, child: Scope, conditionalGuards?: ReadonlyMap<string, ConditionalGuard>): Choice {
    const atom = this.struct(expr.declarations, child, expr.span);
    const failure = child.comprehensions?.failure;

    if (failure) return { branches: [], sources: failure };

    const embeddings = child.embeddings?.value;
    if (embeddings !== undefined && embeddings.remaining.length > 0) {
      if (conditionalGuards !== undefined) {
        fail("unsupported", "Combining a finite struct selector with residual embeddings requires branch-local evaluation", expr.span);
      }

      const value = this.embeddedStructValue(atom, child, embeddings);
      if (value.branches.length === 1 && value.branches[0]?.kind === "struct") {
        this.context.structOperands.add(value);
      }

      return value;
    }

    if (conditionalGuards === undefined) return this.structOperand(atom);

    const deferred = this.deferred && this.containsDeferredValues(choice(atom));
    return this.structOperand({ ...atom, conditionalGuards, ...(deferred ? { deferredConditionalFields: true } : {}) });
  }

  private expr(
    expr: Expr,
    closed: boolean,
    scope: Scope,
    owner?: Binding,
    allowStructReference: boolean | "closeReference" = false,
  ): Choice {
    this.budget.consume(expr.span);
    const sources = [expr.span];
    switch (expr.kind) {
      case "literal": {
        const value = expr.value;
        let type: "null" | "bool" | "string" | "bytes" | "int" | "float" = expr.decimal === true ? "float" : "int";
        if (value === null) {
          type = "null";
        } else if (typeof value === "boolean") {
          type = "bool";
        } else if (typeof value === "string") {
          type = "string";
        } else if (value instanceof CueBytes) {
          type = "bytes";
        }

        return choice({
          kind: "scalar",
          type,
          literal: value,
          sources,
          ...(expr.numberText === undefined ? {} : { numberText: expr.numberText }),
        });
      }
      case "interpolation":
        return this.labelString(expr, scope) ?? this.interpolate(expr, scope);
      case "byteInterpolation": {
        const parts: string[] = [];
        let size = 0;
        for (const part of expr.parts) {
          this.budget.consume(expr.span);
          let bytes: CueBytes;
          if (part instanceof CueBytes) {
            bytes = part;
          } else {
            const operand = this.literalOperand(part, scope, "interpolation operand");
            if (operand?.literal instanceof CueBytes) {
              bytes = operand.literal;
            } else {
              const text = literalInterpolation(operand, part.span);
              if (text === undefined) return { branches: [], sources };

              bytes = CueBytes.fromText(text);
            }
          }

          size += bytes.length;
          this.budget.consume(expr.span, Math.ceil(bytes.length / 32));
          if (size > limits.string) fail("limit", "CUE byte interpolation exceeds the byte limit", expr.span);

          parts.push(bytes.data);
        }

        return choice({ kind: "scalar", type: "bytes", literal: new CueBytes(parts.join("")), sources });
      }
      case "bottom":
        return { branches: [], sources };
      case "primitive":
        return choice({ kind: "scalar", type: expr.type === "_" ? "any" : expr.type, sources });
      case "bound": {
        const value =
          isNumeric(expr.value) ? expr.value : this.literalOperand(expr.value, scope, "bound")?.literal;

        return isNumeric(value) || typeof value === "string" || value instanceof CueBytes
          ? choice(bound(expr.op, value, expr.span))
          : { branches: [], sources };
      }
      case "not":
      case "logicalAnd":
      case "logicalOr": {
        const result = expr.kind === "not" ? this.negation(expr.value, scope) : this.logical(expr, scope);

        return result === undefined
          ? { branches: [], sources }
          : choice({ kind: "scalar", type: "bool", literal: result, sources });
      }
      case "comparison": {
        let left = concreteOperand(this.operandValue(expr.first, scope), this.budget, expr.first.span);
        let result: boolean | undefined;
        let leftLiteralBottom = expr.first.kind === "bottom";
        let incomplete = directAnd(expr.first);
        for (const { op, value, span } of expr.terms) {
          const right = concreteOperand(this.operandValue(value, scope), this.budget, value.span);
          incomplete ||= directAnd(value);
          if (incomplete && (leftLiteralBottom || value.kind === "bottom")) {
            fail(
              "unsupported",
              "Comparing an incomplete CUE and() result with bottom requires deferred evaluation",
              span,
            );
          }

          result = incomplete
            ? undefined
            : compare(op, left, right, leftLiteralBottom || value.kind === "bottom", this.budget, span);
          left = result === undefined ? undefined : { kind: "scalar", type: "bool", literal: result, sources: [span] };
          leftLiteralBottom = false;
        }

        return result === undefined
          ? { branches: [], sources }
          : choice({ kind: "scalar", type: "bool", literal: result, sources });
      }
      case "sign":
      case "integerArithmetic":
      case "arithmetic": {
        const label = this.labelString(expr, scope);
        if (label !== undefined) return label;

        const value = this.arithmeticValue(expr, scope);
        if (value === undefined) {
          return { branches: [], sources };
        }

        return choice(arithmeticResult(value, expr.span));
      }
      case "regex": {
        const pattern =
          typeof expr.pattern === "string"
            ? expr.pattern
            : this.literalOperand(expr.pattern, scope, "regex operand")?.literal;

        if (pattern === undefined) return { branches: [], sources };

        if (typeof pattern !== "string") {
          fail("unsupported", "A fixed unary CUE regex bound requires a string pattern", expr.span);
        }

        return choice(regexBound(expr.negated === true ? "!~" : "=~", pattern, expr.span, this.budget));
      }
      case "reference":
        return this.recursiveReference(expr, scope) ?? this.reference(expr, scope, allowStructReference);
      case "selection": {
        const receiver = this.expr(expr.value, closed, scope);
        const selectors = expr.selectors.map((selector) => this.resolveSelector(selector, scope));
        if (directAnd(expr.value)) {
          return { branches: [], sources: receiver.sources };
        }

        const field = this.select(
          { presence: "regular", value: receiver },
          selectors,
          0,
          "inline",
          expr.value.kind === "list" || expr.value.kind === "comprehensionList",
        );
        if (field.presence !== "regular" || field.references !== undefined) {
          fail("unsupported", "A CUE selection must resolve to a regular value", expr.span);
        }

        return field.value;
      }
      case "struct": {
        const child = this.structScope(expr, scope, closed, owner);
        const finite = (child.comprehensions || child.dynamic) && this.finiteFields(expr, closed, scope, owner);
        return finite ?? this.orderedConditionalFields(expr, child, scope) ?? this.structValue(expr, child);
      }
      case "close":
        return this.closeStruct(expr, closed, scope, owner);
      case "builtin":
        return this.builtin(expr, scope);
      case "call":
        return this.standardCall(expr, scope);
      case "comprehensionList": {
        if (!this.checkedComprehensions.has(expr)) {
          checkNames(expr, (name, span) => this.findLexicalScope(scope, name, span) !== undefined, this.budget);
          this.checkedComprehensions.add(expr);
        }

        const prefix: Choice[] = [];
        for (const item of expr.prefix) {
          if (item.kind !== "comprehension") {
            prefix.push(this.listItem(item, closed, scope));
          } else if (
            !this.comprehension(item, scope, closed, (body, bodyScope) => {
              const value = this.embeddingValue(body, bodyScope, false);
              prefix.push(value);

              return true;
            })
          ) {
            return { branches: [], sources };
          }
        }

        return choice({
          kind: "list",
          sources,
          prefix,
          rest: expr.rest ? this.expr(expr.rest, closed, scope) : undefined,
        });
      }
      case "list":
        return this.listValue(expr, closed, scope, (item) => this.listItem(item, closed, scope));
      case "default":
        return fail("unsupported", "Default markers must be immediate disjunction alternatives", expr.span);
      case "embeddingGroup": {
        let result = this.expr(present(expr.values[0]), closed, scope);
        for (const operand of expr.values.slice(1)) {
          const value = this.expr(operand, closed, scope);
          if ([result, value].some((choice) => choice.branches.some((atom) => atom.kind === "struct" && atom.closed))) {
            fail("unsupported", "Multiple closed CUE embeddings in a list comprehension are unsupported", expr.span);
          }

          result = this.meet(result, value);
        }
        return result;
      }
      case "and":
        return this.conjunction(expr.values, (operand) =>
          this.expr(operand, closed, scope, owner, allowStructReference),
        );
      case "or": {
        const value = this.combineAlternatives(
          this.disjuncts(expr.values, closed, scope),
          expr.values.some((operand) => operand.kind === "default"),
          sources,
        );
        const literals = expr.values.every(
          (operand) => (operand.kind === "default" ? operand.value : operand).kind === "literal",
        );
        return literals ? authoredLiteralChoice(value) : value;
      }
    }
  }

  private markFoldMaterialization(value: Choice): Choice {
    if (value.foldMayDefer || value.branches.length === 0) {
      return value;
    }

    const projected: Choice = { ...value, foldMayDefer: true };
    for (const metadata of [
      this.context.structOperands,
      this.context.shallowClosed,
      this.context.shallowDefinitions,
      this.context.closedConjunctions,
    ]) {
      if (metadata.has(value)) {
        metadata.add(projected);
      }
    }

    return projected;
  }

  private combineAlternatives(
    alternatives: Iterable<Alternative>,
    hasMarks: boolean,
    sources: readonly Span[],
  ): Choice {
    const closure = { needsClosure: false, embedsShallowDefinition: false, closeOperand: true };
    const result = combineAlternatives(alternatives, hasMarks, sources, this.budget, (value, surviving, span) => {
      if (
        this.context.hasNestedDefinitions &&
        surviving.some((atom) => definitionNeedsBranchEvaluation(atom, this.budget))
      ) {
        fail(
          "unsupported",
          "An incomplete validator in a nested CUE definition requires branch-local evaluation",
          span,
        );
      }

      closure.closeOperand &&=
        this.context.structOperands.has(value) ||
        this.context.closeDisjunctions.has(value) ||
        surviving.every((atom) => atom.kind === "scalar" || atom.kind === "list");
      closure.needsClosure ||= this.context.closedConjunctions.has(value);
      closure.embedsShallowDefinition ||= surviving.length > 0 && this.context.shallowDefinitions.has(value);
    });
    if (closure.needsClosure) {
      this.context.closedConjunctions.add(result);
    }
    if (closure.closeOperand && result.branches.some((atom) => atom.kind === "struct")) {
      this.context.closeDisjunctions.add(result);
    }

    if (closure.embedsShallowDefinition && result.branches.length === 1) {
      this.context.shallowDefinitions.add(result);
    }

    return result;
  }
}

export function analyze(
  files: readonly CueFile[],
  imports: ReadonlyMap<string, FileImports>,
  context: AnalysisContext,
): ProgramModel {
  const first = files[0];
  if (!first) {
    throw new RangeError("At least one CUE source file is required");
  }

  const declarations: Declaration[] = [];
  for (const file of files) {
    declarations.push(...file.declarations.filter((declaration) => declaration.kind !== "let"));
  }
  const analyzer = new Analyzer(declarations, first.span, imports, context);
  const budget = context.budget;
  const previous = budget.mergeAuthoredDefinitions;
  budget.mergeAuthoredDefinitions = (left, right, depth) => analyzer.mergeAuthoredDefinitions(left, right, depth);
  try {
    analyzer.checkBindings(files);
    return analyzer.model();
  } finally {
    if (previous === undefined) delete budget.mergeAuthoredDefinitions;
    else budget.mergeAuthoredDefinitions = previous;
  }
}
