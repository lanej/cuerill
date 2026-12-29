import { combineAlternatives } from "./disjunction.js";
import { finiteStructProduct, sameAlternative } from "./equivalence.js";
import type { Alternative, ScalarAlternativePlan, StructuralAlternativePlan } from "./disjunction.js";
import type { ListTransform } from "./stdlib-list.js";
import type { NumericReducer } from "./stdlib-list-numeric.js";
import { isHiddenFieldKey, memberName } from "./field-name.js";
import { CueBytes } from "./bytes.js";
import type { InterpolationPart } from "./interpolation.js";
import type { PredicatePlan } from "./predicate.js";
import type { ScalarCallArgument, ScalarCallPlan } from "./scalar-call.js";
import type { ArithmeticExpression, ArithmeticStep } from "./arithmetic-plan.js";
import { fail, limits, present } from "./ast.js";
import type { Bound, Presence, RegexOperator, Scalar, Span } from "./ast.js";
import { labelRegexWork, labelSteps, testLabel } from "./label.js";
import { compareNumeric, ExactDecimal, isNumeric, sameScalar } from "./numeric.js";
import type { CueNumber } from "./numeric.js";
import { bindLabel } from "./label-binding.js";
import type { LabelTerm } from "./label-binding.js";
import type { LabelMatcher } from "./label.js";
import { joinLiteralDefaultClauses, resolveLiteralDefaults } from "./literal-defaults.js";
import type { LiteralDefaultClause } from "./literal-defaults.js";
import {
  conflictsAtPresentListConstraints,
  definitionNeedsBranchEvaluation,
  pendingDefinitionValidator,
} from "./list-constraints.js";
import { intersectListLength, violatesPresentListLength } from "./list-length.js";
import type { ListLength, ListLengthOperator } from "./list-length.js";
import { satisfiesOrder, stringOrder, stringOrderWork } from "./ordering.js";
import type { StringLimit } from "./ordering.js";
import { compileRegex, regexConstraintsWork, testRegex } from "./regex.js";
import type { RegexConstraint } from "./regex.js";
import { matchesStringTests, stringTestsWork } from "./string-tests.js";
import type { StringTest } from "./string-tests.js";
import { authoredStringOrder, permanentStringConflict } from "./string-list-order.js";
import { authoredUniqueness, keyStability, needleIdentity } from "./list-equality.js";
import type { ListNeedle } from "./list-equality.js";
import type { ListMatch } from "./list-match.js";

interface Located {
  readonly sources: readonly Span[];
}
export type Kind = "string" | "bytes" | "number" | "int" | "float" | "bool" | "null" | "any";

export interface Choice extends Located {
  readonly branches: readonly Atom[];
  readonly defaults?: readonly Atom[];
  readonly lastMarked?: readonly Atom[];
  readonly nestedDefaults?: true;
  /** A disjunction alternative introduced its own default marks. */
  readonly groupedDefaultMarks?: true;
  /** Original scalar branches, kept for replay after a later hard constraint. */
  readonly scalarAlternativePlan?: ScalarAlternativePlan;
  readonly unresolvedDefaults?: true;
  /** A narrowing exposed distinct scalar preferences in equivalent structural arms. */
  readonly separatedScalarDefaults?: true;
  /** Products before equivalent default choices were collapsed for presentation. */
  readonly structuralProductHistory?: Choice;
  /** Partially evaluated struct products with identical finite field values have coalesced. */
  readonly crossedProducts?: true;
  /** Preserve the enclosing defaults until a later hard struct constraint has filtered their members. */
  readonly structuralAlternativePlan?: StructuralAlternativePlan;
  /** A default has already interacted with constraints or other preferences. */
  readonly conjoinedDefaults?: "filtered" | "competing";
  /** Reviving these branches can change default inheritance in an enclosing disjunction. */
  readonly pendingListDefaults?: readonly Atom[];
  readonly unresolvedListDefaults?: true;
  /** A computed list may postpone a mixed-kind and() conflict until unification. */
  readonly foldMayDefer?: true;
  /** Closure provenance needed when a package re-exports a value. */
  readonly importClosure?: "shallow" | "merged" | "view";
  readonly literalDefaultClauses?: readonly LiteralDefaultClause[];
  readonly patternDefaults?: "unmarked" | "marked" | "ambiguous";
  /** Product members that carry the original marks of each flat struct disjunction. */
  readonly conjunctDefaultGroups?: readonly ReadonlySet<Atom>[];
  readonly disjunctiveConjuncts?: {
    readonly count: number;
    readonly marked: boolean;
    readonly commonDefault?: Constraint;
  };
}

export interface Constraint extends Located {
  readonly kind: "scalar";
  readonly type: Kind;
  readonly literal?: Scalar;
  readonly numberText?: string | null;
  readonly derivedNumberSpelling?: true;
  readonly labelTerms?: readonly LabelTerm[];
  readonly lower?: Limit;
  readonly upper?: Limit;
  readonly stringLower?: StringLimit;
  readonly stringUpper?: StringLimit;
  readonly regex?: readonly RegexConstraint[];
  readonly stringTests?: readonly StringTest[];
}

export interface Limit {
  readonly value: CueNumber;
  readonly inclusive: boolean;
}

export interface PathReference {
  readonly name: string;
  readonly span: Span;
  readonly scope?: symbol;
  readonly selectors?: readonly (string | number)[];
  readonly indexPath?: readonly IndexedStep[];
}

export type IndexKey = PathReference | { readonly plan: readonly ArithmeticStep[]; readonly span: Span };
export type IndexedStep = string | number | IndexKey;

export type AliasReference = PathReference & {
  readonly operation?: undefined;
  readonly hidden?: { readonly key: string; readonly index: number };
  /** Offsets in the source path that select public definitions instead of data fields. */
  readonly definitionSteps?: readonly number[];
  readonly packageReceiver?: true;
  readonly copiesStruct?: true;
  readonly checkStructCopy?: true;
  readonly closedDestination?: true;
  /** This bare alias is part of an authored, scalar-constrained local cycle. */
  readonly scalarCycle?: true;
};
export type LengthReference = PathReference & { readonly operation: "length" };
export type OperandReference = AliasReference | LengthReference;
export type DirectReference = OperandReference | BoundReference;

export interface ArithmeticReference {
  readonly operation: "arithmetic";
  readonly bound?: Bound | RegexOperator;
  readonly span: Span;
  readonly plan: readonly ArithmeticStep[];
}

export interface PredicateReference {
  readonly operation: "predicate";
  readonly span: Span;
  readonly plan: PredicatePlan;
  readonly hasScalarCalls?: true;
}

export interface InterpolationReference {
  readonly operation: "interpolation";
  readonly span: Span;
  readonly plan: readonly InterpolationPart[];
  readonly hasScalarCalls?: true;
  readonly authored?: { readonly text: string; used: boolean };
}

export interface ScalarCallReference {
  readonly operation: "scalarCall";
  readonly span: Span;
  readonly plan: ScalarCallPlan;
}

export interface ListValidatorReference {
  readonly operation: "listValidator";
  readonly span: Span;
  readonly plan: {
    readonly operator: ListLengthOperator | "Contains";
    readonly operand: OperandReference | ArithmeticExpression;
  };
}

export interface JsonDecodeReference {
  readonly operation: "jsonDecode";
  readonly span: Span;
  readonly plan: {
    readonly argument: ScalarCallArgument;
    readonly stream: boolean;
    readonly independentShape?: true;
  };
  readonly closed?: true;
}

export interface JsonMarshalReference {
  readonly operation: "jsonMarshal";
  readonly span: Span;
  readonly plan: { readonly operand: AliasReference; readonly stream: boolean };
  readonly needsSourceRepresentation?: true;
}

export interface ListSliceReference {
  readonly operation: "listSlice";
  readonly span: Span;
  readonly plan: {
    readonly source: AliasReference;
    readonly start: number | IndexKey;
    readonly end: number | IndexKey | undefined;
    readonly explicitList: boolean;
  };
  readonly needsListClosure?: true;
}

export interface StringListReference {
  readonly operation: "stringList";
  readonly span: Span;
  readonly plan: {
    readonly name: "Split" | "Runes";
    readonly arguments: readonly ScalarCallArgument[];
  };
}

export type StringJoinInput =
  | { readonly kind: "field"; readonly source: AliasReference }
  | { readonly kind: "list"; readonly items: readonly ScalarCallArgument[] }
  | { readonly kind: "call"; readonly plan: StringListReference["plan"] }
  | { readonly kind: "fixed"; readonly value: Choice };

export interface StringJoinReference {
  readonly operation: "stringJoin";
  readonly span: Span;
  readonly plan: {
    readonly input: StringJoinInput;
    readonly separator: ScalarCallArgument;
  };
}

export interface NumericReductionReference {
  readonly operation: "numericReduction";
  readonly span: Span;
  readonly plan: { readonly name: NumericReducer; readonly input: AliasReference | ListTransformReference };
}

export interface ListTransformStep {
  readonly name: ListTransform;
  readonly span: Span;
  readonly arguments: readonly ScalarCallArgument[];
}

export interface ListTransformReference {
  readonly operation: "listTransform";
  readonly span: Span;
  readonly plan: {
    readonly source: AliasReference | Choice;
    readonly steps: readonly ListTransformStep[];
  };
}

interface ComprehensionStep {
  readonly sources: readonly AliasReference[];
  readonly hasAuthoredDestination?: true;
  expand(
    inputs: readonly Choice[],
    closure: "open" | "deferred" | "apply",
    destination: Choice | undefined,
    budget: Budget,
  ): Choice;
}

export interface ComprehensionReference {
  readonly operation: "comprehension";
  readonly span: Span;
  readonly closed?: true;
  /** Constraints authored in the same scope, before inheriting its closure. */
  readonly destination?: Choice;
  readonly plan: {
    readonly shape: "list" | "struct";
    readonly steps: readonly ComprehensionStep[];
  };
}

export type ScalarChoicePlan =
  | { readonly kind: "value"; readonly value: Choice; readonly span: Span }
  | { readonly kind: "definition"; readonly source: AliasReference; readonly span: Span }
  | { readonly kind: "arithmetic"; readonly steps: readonly ArithmeticStep[]; readonly span: Span }
  | { readonly kind: "and"; readonly operands: readonly ScalarChoicePlan[]; readonly span: Span }
  | {
      readonly kind: "or";
      readonly operands: readonly { readonly plan: ScalarChoicePlan; readonly marked: boolean }[];
      readonly span: Span;
    };

export interface ScalarChoiceReference {
  readonly operation: "scalarChoice";
  readonly span: Span;
  readonly plan: ScalarChoicePlan;
  readonly reads: readonly OperandReference[];
}

export type ComputationReference =
  | ArithmeticReference
  | InterpolationReference
  | PredicateReference
  | ScalarCallReference
  | ListValidatorReference
  | JsonDecodeReference
  | JsonMarshalReference
  | ListSliceReference
  | StringListReference
  | StringJoinReference
  | NumericReductionReference
  | ListTransformReference
  | ComprehensionReference
  | ScalarChoiceReference;
export type FieldReference = DirectReference | ComputationReference;

export function isComputationReference(reference: FieldReference): reference is ComputationReference {
  return (
    reference.operation === "arithmetic" ||
    reference.operation === "interpolation" ||
    reference.operation === "predicate" ||
    reference.operation === "scalarCall" ||
    reference.operation === "listValidator" ||
    reference.operation === "jsonDecode" ||
    reference.operation === "jsonMarshal" ||
    reference.operation === "listSlice" ||
    reference.operation === "stringList" ||
    reference.operation === "stringJoin" ||
    reference.operation === "numericReduction" ||
    reference.operation === "listTransform" ||
    reference.operation === "comprehension" ||
    reference.operation === "scalarChoice"
  );
}

export type BoundReference = PathReference & {
  readonly operation: Bound;
  /** The source family established by deferred preparation for a live bound. */
  readonly valueType?: "number" | "string" | "bytes";
};

export function isBoundReference(reference: FieldReference): reference is BoundReference {
  return reference.operation !== undefined && reference.operation !== "length" && !isComputationReference(reference);
}

export function fieldReferenceSteps(reference: FieldReference): number {
  if (isComputationReference(reference)) return 1;

  const steps = 1 + (reference.selectors?.length ?? 0);
  if (reference.indexPath === undefined) return steps;

  return reference.indexPath.reduce<number>((count, step) => {
    if (typeof step !== "object") return count + 1;

    return count + ("plan" in step ? step.plan.length + 1 : fieldReferenceSteps(step));
  }, steps);
}

export function sameFieldReference(left: FieldReference, right: FieldReference): boolean {
  if (left.operation === "comprehension" && right.operation === "comprehension") {
    return left.plan === right.plan && left.closed === right.closed && left.destination === right.destination;
  }

  if (isComputationReference(left) || isComputationReference(right)) {
    return (
      isComputationReference(left) &&
      isComputationReference(right) &&
      left.operation === right.operation &&
      left.plan === right.plan
    );
  }

  return (
    left.operation === right.operation &&
    samePathReference(left, right) &&
    (left.operation !== undefined ||
      right.operation !== undefined ||
      (left.packageReceiver === right.packageReceiver &&
        left.hidden?.key === right.hidden?.key &&
        left.hidden?.index === right.hidden?.index &&
        left.definitionSteps?.length === right.definitionSteps?.length &&
        (left.definitionSteps?.every((step, index) => step === right.definitionSteps?.[index]) ?? true)))
  );
}

function samePathReference(left: PathReference, right: PathReference): boolean {
  return (
    left.name === right.name &&
    left.scope === right.scope &&
    left.selectors?.length === right.selectors?.length &&
    sameIndexPath(left.indexPath, right.indexPath) &&
    (left.selectors?.every((part, index) => part === right.selectors?.[index]) ?? true)
  );
}

function sameIndexPath(left: readonly IndexedStep[] | undefined, right: readonly IndexedStep[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;

  return left.length === right.length && left.every((step, index) => {
    const other = right[index];
    if (typeof step !== "object" || typeof other !== "object") return step === other;

    if ("plan" in step) return "plan" in other && step.plan === other.plan;

    return !("plan" in other) && samePathReference(step, other);
  });
}

export interface FieldValue {
  /** Original selector constraint when its default selected the receiver's fields. */
  readonly defaultedGuard?: Choice;
  readonly presence: Presence;
  readonly value: Choice;
  readonly references?: readonly FieldReference[];
}

export interface LabelRule {
  readonly matcher: LabelMatcher;
  readonly bindings?: ReadonlySet<symbol>;
  readonly value: Choice;
}

/** A label must pass every closed scope, even if an open conjunct accepts it. */
export interface LabelClosure {
  readonly fields: ReadonlyMap<string, FieldValue>;
  readonly matchers: readonly LabelMatcher[];
}

export interface NestedDefinitions {
  readonly definitions?: ReadonlyMap<string, Choice>;
  readonly hiddenConstraints?: ReadonlyMap<string, Exclude<Presence, "regular">>;
  /** These definitions were read before a later conjunct could refine them. */
  readonly definitionReads?: Set<string>;
  readonly recursivelyScopedDefinitions?: ReadonlySet<string>;
}

export interface ConditionalGuard {
  /** Constraints on the discriminator before selecting any conditional fields. */
  readonly domain: Choice;
  readonly regular: boolean;
  readonly ordered?: true;
}

export interface Struct extends Located, NestedDefinitions {
  readonly kind: "struct";
  readonly fields: ReadonlyMap<string, FieldValue>;
  readonly conditionalGuards?: ReadonlyMap<string, ConditionalGuard>;
  readonly deferredConditionalFields?: true;
  readonly lexicalScopes?: ReadonlySet<symbol>;
  readonly pattern: Choice | undefined;
  readonly labelRules?: readonly LabelRule[];
  readonly labelClosures?: readonly LabelClosure[];
  readonly closed: boolean;
  /** An ellipsis prevents this receiver from imposing a new label closure. */
  readonly hasEllipsis?: true;
  readonly authoredFieldOrder?: true;
  readonly recursivelyClosed?: true;
  /** A closure emitted by a generator can receive other contributions from its own struct. */
  readonly generatedClosure?: true;
  /** Preserve missing-key behavior for generated results during JSON Final. */
  readonly generatedStruct?: true;
}

export interface List extends Located {
  readonly kind: "list";
  readonly prefix: readonly Choice[];
  readonly rest: Choice | undefined;
  readonly lengthBounds?: ListLength;
  readonly uniqueItems?: true;
  readonly sortedStrings?: true;
  readonly contains?: readonly ListNeedle[];
  readonly matches?: readonly ListMatch[];
  readonly sliceOrigin?: { readonly span: Span; readonly writtenList: boolean };
  /** Preserve definite index failures through aliases during JSON Final. */
  readonly generatedList?: true;
}

export interface RecursiveDefinition {
  readonly name: string;
  body?: Choice;
}

export interface RecursiveStruct extends Located {
  readonly kind: "recursive";
  readonly definition: RecursiveDefinition;
}

export type Atom = Constraint | Struct | List | RecursiveStruct;

export function recursiveBody(atom: RecursiveStruct): Choice {
  const body = atom.definition.body;
  if (body === undefined) {
    fail(
      "unsupported",
      "A recursive CUE definition is not available during structural analysis",
      present(atom.sources[0]),
    );
  }

  return body;
}

export class Budget {
  remaining: number = limits.work;
  mergeAuthoredDefinitions?: (left: Choice, right: Choice, depth: number) => Choice | undefined;
  retainScalarDefaultGroups = false;
  scalarDefaultReplays = 0;

  constructor(private readonly charge?: (units: number) => void) {}

  consume(span: Span, amount = 1): void {
    this.charge?.(amount);
    this.remaining -= amount;
    if (this.remaining < 0) {
      fail("limit", "CUE semantic work limit exceeded", span);
    }
  }
}

export function inheritsListClosure(list: List): boolean {
  return list.lengthBounds === undefined && list.uniqueItems !== true;
}

export function choice(atom: Atom): Choice {
  return { branches: [atom], sources: atom.sources };
}

export function replaceBranches(
  value: Choice,
  branches: readonly Atom[],
  replacements: ReadonlyMap<Atom, Atom>,
  budget: Budget,
): Choice {
  const span = present(value.sources[0]);
  const remap = (members: Iterable<Atom>): Atom[] => {
    const mapped: Atom[] = [];
    for (const member of members) {
      budget.consume(span);
      const replacement = replacements.get(member);
      if (replacement !== undefined) mapped.push(replacement);
    }

    return mapped;
  };

  const result = {
    ...value,
    branches,
    ...(value.defaults ? { defaults: remap(value.defaults) } : {}),
    ...(value.lastMarked ? { lastMarked: remap(value.lastMarked) } : {}),
    ...(value.pendingListDefaults ? { pendingListDefaults: remap(value.pendingListDefaults) } : {}),
    ...(value.conjunctDefaultGroups
      ? { conjunctDefaultGroups: value.conjunctDefaultGroups.map((group) => new Set(remap(group))) }
      : {}),
  };
  if (
    result.scalarAlternativePlan !== undefined ||
    result.structuralProductHistory !== undefined ||
    result.structuralAlternativePlan !== undefined
  ) {
    budget.consume(span, branches.length);
    if (branches.length !== value.branches.length || branches.some((branch, index) => branch !== value.branches[index])) {
      delete result.scalarAlternativePlan;
      delete result.structuralProductHistory;
      delete result.structuralAlternativePlan;
    }
  }

  return result;
}

export function operandBranches(value: Choice): readonly Atom[] {
  return value.defaults !== undefined &&
    value.defaults.length > 0 &&
    value.unresolvedDefaults !== true &&
    value.unresolvedListDefaults !== true &&
    value.patternDefaults !== "ambiguous"
    ? value.defaults
    : value.branches;
}

function needsConditionalDefaultProof(domain: Choice): boolean {
  const conjuncts = domain.disjunctiveConjuncts;

  return (
    domain.conjoinedDefaults === "competing" &&
    conjuncts !== undefined &&
    conjuncts.count >= 3 &&
    conjuncts.commonDefault === undefined
  );
}

export function conditionalGuardDefault({ domain, regular }: ConditionalGuard, budget: Budget): Constraint | undefined {
  const span = present(domain.sources[0]);
  budget.consume(span);
  if (!regular) return undefined;

  if (needsConditionalDefaultProof(domain)) {
    fail("unsupported", "Competing CUE conditional guard defaults need branch-local evaluation", span);
  }

  const candidates = operandBranches(domain);
  if (candidates === domain.branches) return undefined;

  budget.consume(span, candidates.length);
  const preferred = candidates[0];

  return preferred?.kind === "scalar" &&
    "literal" in preferred &&
    candidates.every((candidate) => sameLiteral(candidate, preferred))
    ? preferred
    : undefined;
}

export function activateConditionalGuards(atom: Atom, budget: Budget): Atom | undefined {
  if (atom.kind !== "struct" || atom.conditionalGuards === undefined) return atom;

  const { conditionalGuards, ...resolved } = atom;
  let fields: Map<string, FieldValue> | undefined;
  let pending: Map<string, ConditionalGuard> | undefined;
  for (const [name, guard] of conditionalGuards) {
    const preferred = conditionalGuardDefault(guard, budget);
    if (preferred === undefined) continue;

    const span = present(guard.domain.sources[0]);
    const field = atom.fields.get(name);
    if (field === undefined) return undefined;

    const value = guard.ordered === true ? meet(field.value, choice(preferred), budget) : field.value;
    if (value.branches.length === 0 || !value.branches.some((branch) => sameLiteral(branch, preferred))) return undefined;

    if (fields === undefined) {
      budget.consume(span, atom.fields.size + conditionalGuards.size);
      fields = new Map(atom.fields);
      pending = new Map(conditionalGuards);
    }

    fields.set(name, { ...field, value, presence: "regular", defaultedGuard: guard.domain });
    present(pending).delete(name);
  }

  if (fields === undefined) return atom;

  return { ...resolved, fields, ...(present(pending).size > 0 ? { conditionalGuards: present(pending) } : {}) };
}

/** Select only guards proved by their own defaults at a concrete read. */
export function activateConditionalDefaults(value: Choice, budget: Budget): Choice {
  if (
    !value.branches.some((atom) => {
      if (atom.kind !== "struct" || atom.conditionalGuards === undefined) return false;

      for (const { domain } of atom.conditionalGuards.values()) {
        budget.consume(present(domain.sources[0]));
        if (domain.defaults !== undefined || needsConditionalDefaultProof(domain)) return true;
      }

      return false;
    })
  ) {
    return value;
  }

  const replacements = new Map<Atom, Atom>();
  const branches: Atom[] = [];
  let changed = false;
  for (const atom of value.branches) {
    budget.consume(present(value.sources[0]));
    const active = activateConditionalGuards(atom, budget);
    changed ||= active !== atom;
    if (active !== undefined) {
      replacements.set(atom, active);
      branches.push(active);
    }
  }

  return changed ? replaceBranches(value, branches, replacements, budget) : value;
}

export function presentOperandBranches(value: Choice, spend: (units?: number) => void): readonly Atom[] {
  if (value.branches.length < 2) return operandBranches(value);

  const candidates = operandBranches(value);
  const preferred = candidates.filter((atom) => !conflictsAtPresentListConstraints(atom, spend));
  if (preferred.length > 0 || candidates === value.branches) return preferred;

  return value.branches.filter((atom) => !conflictsAtPresentListConstraints(atom, spend));
}

export function isNumber(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))
  );
}

export function acceptsScalar(value: unknown, scalar: Constraint, budget?: Budget): boolean {
  switch (scalar.type) {
    case "bytes":
      if (!(value instanceof CueBytes)) return false;

      break;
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
    case "int":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        return false;
      }

      break;
    case "float":
      if (!isNumber(value) || Number.isInteger(value)) {
        return false;
      }

      break;
    case "any":
      break;
  }
  return satisfiesRefinements(value, scalar, budget);
}

function satisfiesRefinements(value: unknown, scalar: Constraint, budget?: Budget): boolean {
  if ("literal" in scalar && !sameScalar(scalar.literal, value)) {
    return false;
  }

  if (isNumeric(value)) {
    if (scalar.lower && !satisfiesOrder(scalar.lower.inclusive ? ">=" : ">", compareNumeric(value, scalar.lower.value))) {
      return false;
    }

    if (scalar.upper && !satisfiesOrder(scalar.upper.inclusive ? "<=" : "<", compareNumeric(value, scalar.upper.value))) {
      return false;
    }
  }

  const text = value instanceof CueBytes ? value.data : value;
  if (typeof text === "string") {
    const { stringLower, stringUpper } = scalar;
    if (stringLower && !satisfiesOrder(stringLower.inclusive ? ">=" : ">", stringOrder(text, stringLower.value))) {
      return false;
    }

    if (stringUpper && !satisfiesOrder(stringUpper.inclusive ? "<=" : "<", stringOrder(text, stringUpper.value))) {
      return false;
    }
  }

  return (
    (!scalar.stringTests || (typeof value === "string" && matchesStringTests(value, scalar.stringTests, budget))) &&
    (!scalar.regex || (typeof value === "string" && scalar.regex.every((regex) => testRegex(regex, value))))
  );
}

export function regexBound(op: RegexOperator, pattern: string, span: Span, budget: Budget): Constraint {
  budget.consume(span, 1 + pattern.length);
  const regex = compileRegex(pattern, span, (units) => {
    budget.consume(span, units);
  });

  return {
    kind: "scalar",
    type: "string",
    regex: [op === "=~" ? regex : { ...regex, asciiOnly: false, negated: true }],
    sources: [span],
  };
}

export function bound(op: Bound, value: CueNumber | string | CueBytes, span: Span): Constraint {
  const inclusive = op.length === 2;
  const upper = op.startsWith("<");
  if (typeof value === "string" || value instanceof CueBytes) {
    const limit = { value: typeof value === "string" ? value : value.data, inclusive };

    return {
      kind: "scalar",
      type: typeof value === "string" ? "string" : "bytes",
      sources: [span],
      ...(upper ? { stringUpper: limit } : { stringLower: limit }),
    };
  }

  const limit = { value, inclusive };

  return {
    kind: "scalar",
    type: "number",
    sources: [span],
    ...(upper ? { upper: limit } : { lower: limit }),
  };
}

export function stringBoundsWork(value: string, constraint: Constraint): number {
  const { stringLower, stringUpper } = constraint;

  return (
    (stringLower ? stringOrderWork(value, stringLower.value) : 0) +
    (stringUpper ? stringOrderWork(value, stringUpper.value) : 0)
  );
}

function tighterStringLimit(
  first: StringLimit | undefined,
  second: StringLimit | undefined,
  lower: boolean,
  compare: (a: string, b: string) => number,
): StringLimit | undefined {
  if (!first || !second) return first ?? second;

  const order = compare(first.value, second.value);
  if (order === 0) return first.inclusive ? second : first;

  const firstIsHigher = order > 0;
  return firstIsHigher === lower ? first : second;
}

function moreRestrictive(first: Limit | undefined, second: Limit | undefined, higher: boolean): Limit | undefined {
  if (!first || !second) {
    return first ?? second;
  }

  const order = compareNumeric(first.value, second.value);
  if (order === 0) return first.inclusive ? second : first;

  return (order > 0) === higher ? first : second;
}

function integerLimit(limit: Limit, lower: boolean): CueNumber {
  const { value, inclusive } = limit;
  if (typeof value === "bigint") {
    return inclusive ? value : value + (lower ? 1n : -1n);
  }

  if (value instanceof ExactDecimal) {
    const whole = value.coefficient / 10n ** BigInt(value.scale);
    // This representation is always nonintegral, so an exclusive bound
    // admits the same integer endpoints as an inclusive one.
    if (lower) return value.coefficient > 0n ? whole + 1n : whole;

    return value.coefficient < 0n ? whole - 1n : whole;
  }

  if (lower) return inclusive ? Math.ceil(value) : Math.floor(value) + 1;

  return inclusive ? Math.floor(value) : Math.ceil(value) - 1;
}

function literalOf(a: Constraint, b: Constraint): Pick<Constraint, "literal" | "numberText"> {
  if (!("literal" in a)) {
    return "literal" in b
      ? { literal: b.literal, ...(b.numberText === undefined ? {} : { numberText: b.numberText }) }
      : {};
  }

  const numberText = "literal" in b && a.numberText !== b.numberText ? null : a.numberText;

  return {
    literal: a.literal,
    ...(isNumeric(a.literal) && numberText !== undefined ? { numberText } : {}),
  };
}

function scalarMeet(a: Constraint, b: Constraint, sources: readonly Span[], budget: Budget): Constraint | undefined {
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

  if (a.literal instanceof CueBytes && b.literal instanceof CueBytes) {
    budget.consume(present(sources[0]), Math.ceil(Math.min(a.literal.length, b.literal.length) / 32));
  }

  if ("literal" in a && "literal" in b && !sameScalar(a.literal, b.literal)) {
    return undefined;
  }

  const lower = moreRestrictive(a.lower, b.lower, true);
  const upper = moreRestrictive(a.upper, b.upper, false);
  if (lower && upper) {
    if (type === "int") {
      const min = integerLimit(lower, true);
      const max = integerLimit(upper, false);
      if (compareNumeric(min, max) > 0) {
        return undefined;
      }
    } else {
      const order = compareNumeric(lower.value, upper.value);
      if (order > 0 || (order === 0 && (!lower.inclusive || !upper.inclusive))) return undefined;
    }
  }

  let stringLower: StringLimit | undefined;
  let stringUpper: StringLimit | undefined;
  if (a.stringLower || a.stringUpper || b.stringLower || b.stringUpper) {
    const span = present(sources[0]);
    const compare = (left: string, right: string) => {
      budget.consume(span, stringOrderWork(left, right));
      return stringOrder(left, right);
    };
    stringLower = tighterStringLimit(a.stringLower, b.stringLower, true, compare);
    stringUpper = tighterStringLimit(a.stringUpper, b.stringUpper, false, compare);
    if (stringLower && stringUpper) {
      const order = compare(stringLower.value, stringUpper.value);
      if (order > 0 || (order === 0 && (!stringLower.inclusive || !stringUpper.inclusive))) return undefined;
    }
  }

  const regex = a.regex && b.regex ? [...new Set([...a.regex, ...b.regex])] : (a.regex ?? b.regex);
  let stringTests = a.stringTests ?? b.stringTests;
  if (a.stringTests && b.stringTests) {
    budget.consume(present(sources[0]), a.stringTests.length + b.stringTests.length);
    stringTests = [...new Set([...a.stringTests, ...b.stringTests])];
  }

  if (a.labelTerms && b.labelTerms) {
    budget.consume(present(sources[0]), a.labelTerms.length + b.labelTerms.length);
  }

  const labelTerms =
    a.labelTerms && b.labelTerms ? [...new Set([...a.labelTerms, ...b.labelTerms])] : (a.labelTerms ?? b.labelTerms);
  const result: Constraint = {
    kind: "scalar",
    type,
    sources,
    ...literalOf(a, b),
    ...(a.derivedNumberSpelling || b.derivedNumberSpelling ? { derivedNumberSpelling: true } : {}),
    ...(labelTerms ? { labelTerms } : {}),
    ...(lower ? { lower } : {}),
    ...(upper ? { upper } : {}),
    ...(stringLower ? { stringLower } : {}),
    ...(stringUpper ? { stringUpper } : {}),
    ...(regex ? { regex } : {}),
    ...(stringTests ? { stringTests } : {}),
  };
  if (typeof result.literal === "string") {
    const testsWork = stringTests ? stringTestsWork(result.literal, stringTests) : 0;
    budget.consume(
      present(sources[0]),
      testsWork + regexConstraintsWork(regex, result.literal) + stringBoundsWork(result.literal, result),
    );
  }

  if (result.literal instanceof CueBytes) {
    budget.consume(present(sources[0]), stringBoundsWork(result.literal.data, result));
  }

  if ("literal" in result && !satisfiesRefinements(result.literal, result, budget)) {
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

function matchesLabel(matcher: LabelMatcher, key: string, budget: Budget, span: Span): boolean {
  budget.consume(span, labelSteps(matcher) * (1 + Math.ceil(key.length / 32)) + labelRegexWork(matcher, key));

  return testLabel(matcher, key);
}

export function labelConstraint(
  key: string,
  pattern: Choice | undefined,
  rules: readonly LabelRule[] | undefined,
  budget: Budget,
  depth: number,
): Choice | undefined {
  if (!rules) {
    return pattern;
  }

  let value = pattern;
  for (const rule of rules) {
    const span = present(rule.value.sources[0]);
    if (matchesLabel(rule.matcher, key, budget, span)) {
      const selected =
        rule.bindings === undefined ? rule.value : bindLabel(rule.value, rule.bindings, key, budget, depth);
      value = value ? meet(value, selected, budget, depth, true) : selected;
    }
  }

  return value;
}

function labelClosure(atom: Struct): LabelClosure {
  return { fields: atom.fields, matchers: atom.labelRules?.map((rule) => rule.matcher) ?? [] };
}

export function closeLabels(atom: Struct): Struct {
  if (atom.hasEllipsis) return atom;

  return {
    ...atom,
    closed: true,
    ...(!atom.closed && atom.labelRules && !atom.pattern ? { labelClosures: [labelClosure(atom)] } : {}),
  };
}

export function requireResolvedConditionalFields(atom: Struct, span: Span): void {
  if (atom.conditionalGuards !== undefined || atom.deferredConditionalFields === true) {
    fail("unsupported", "Reading a CUE struct with unresolved conditional fields requires deferred evaluation", span);
  }
}

export function permitsLabel(atom: Struct, key: string, budget: Budget): boolean {
  if (atom.labelClosures) {
    const span = present(atom.sources[0]);

    return atom.labelClosures.every(
      (closure) =>
        closure.fields.has(key) || closure.matchers.some((matcher) => matchesLabel(matcher, key, budget, span)),
    );
  }

  return !atom.closed || atom.pattern !== undefined || atom.fields.has(key);
}

// These definitions have passed standalone live-field analysis. Refinements
// of their owning struct can require checking those definitions again.
export const liveNestedDefinitions = new WeakSet<Choice>();
export const capturedNestedDefinitions = new WeakSet<Choice>();

/** Definition namespaces have no data labels that need coordinated closure. */
export function isDefinitionNamespace(value: Choice): boolean {
  const atom = value.branches[0];

  return value.branches.length === 1 && atom?.kind === "struct" &&
    atom.fields.size === 0 && atom.definitions !== undefined && atom.hiddenConstraints === undefined &&
    atom.pattern === undefined && atom.labelRules === undefined && atom.hasEllipsis !== true &&
    atom.conditionalGuards === undefined && atom.lexicalScopes === undefined;
}

export function combineDefinitions(
  a: NestedDefinitions,
  b: NestedDefinitions,
  budget: Budget,
  depth: number,
  span: Span,
): NestedDefinitions {
  const left = a.definitions;
  const right = b.definitions;
  if (!left || !right) {
    const namespace = left ? a : b;
    const definitions = left ?? right;

    return definitions === undefined
      ? {}
      : {
          definitions,
          ...(namespace.hiddenConstraints === undefined ? {} : { hiddenConstraints: namespace.hiddenConstraints }),
          ...(namespace.definitionReads === undefined ? {} : { definitionReads: namespace.definitionReads }),
          ...(namespace.recursivelyScopedDefinitions === undefined
            ? {}
            : { recursivelyScopedDefinitions: namespace.recursivelyScopedDefinitions }),
        };
  }

  const fixedA = a.recursivelyScopedDefinitions;
  const fixedB = b.recursivelyScopedDefinitions;
  budget.consume(
    span,
    left.size +
      right.size +
      (a.definitionReads?.size ?? 0) +
      (b.definitionReads?.size ?? 0) +
      (fixedA?.size ?? 0) +
      (fixedB?.size ?? 0),
  );
  const definitions = new Map(left);
  const reads = new Set([...(a.definitionReads ?? []), ...(b.definitionReads ?? [])]);
  const fixed = fixedA && fixedB ? new Set([...fixedA, ...fixedB]) : (fixedA ?? fixedB);
  const hiddenConstraints = a.hiddenConstraints || b.hiddenConstraints ? new Map(a.hiddenConstraints) : undefined;
  for (const [name, value] of right) {
    const previous = definitions.get(name);
    if (hiddenConstraints !== undefined) {
      const presence = b.hiddenConstraints?.get(name) ?? "regular";
      const joined = previous === undefined ? presence : withPresence(hiddenConstraints.get(name) ?? "regular", presence);
      if (joined === "regular") {
        hiddenConstraints.delete(name);
      } else {
        hiddenConstraints.set(name, joined);
      }
    }

    if (previous === undefined || previous === value) {
      definitions.set(name, value);
      continue;
    }

    if (liveNestedDefinitions.has(previous) || liveNestedDefinitions.has(value)) {
      fail("unsupported", `Refining the live nested CUE definition ${memberName(name)} requires reevaluation`, span);
    }

    const composite =
      previous.branches.some((branch) => branch.kind !== "scalar") &&
      value.branches.some((branch) => branch.kind !== "scalar");
    const namespaces = composite && isDefinitionNamespace(previous) && isDefinitionNamespace(value);
    let shared: Choice | undefined;
    if (composite && fixed?.has(name) !== true && !isHiddenFieldKey(name)) {
      shared = budget.mergeAuthoredDefinitions?.(previous, value, depth + 1);
      if (shared === undefined && !namespaces) {
        fail("unsupported", `Combining the nested CUE definition ${memberName(name)} requires shared closure`, span);
      }
    }

    const joined = shared ?? meet(previous, value, budget, depth + 1);
    if (composite && pendingDefinitionValidator(joined, budget)) {
      fail("unsupported", `Combining the nested CUE definition ${memberName(name)} requires deferred validator evaluation`, span);
    }

    if (
      joined.branches.length !== 0 &&
      ((a.definitionReads?.has(name) === true && !preservesDefinition(previous, joined)) ||
        (b.definitionReads?.has(name) === true && !preservesDefinition(value, joined)))
    ) {
      fail("unsupported", `Changing the referenced nested CUE definition ${memberName(name)} requires reevaluation`, span);
    }

    definitions.set(name, joined);
  }

  return {
    definitions,
    definitionReads: reads,
    ...(hiddenConstraints && hiddenConstraints.size > 0 ? { hiddenConstraints } : {}),
    ...(fixed ? { recursivelyScopedDefinitions: fixed } : {}),
  };
}

export function sameDefinitions(left: Struct, right: Struct, same: (first: Choice, other: Choice) => boolean): boolean {
  const a = left.definitions;
  const b = right.definitions;
  if (a === b && left.hiddenConstraints === right.hiddenConstraints) return true;

  if (!a || !b || a.size !== b.size) return false;

  for (const [name, value] of a) {
    const other = b.get(name);
    if (!other || left.hiddenConstraints?.get(name) !== right.hiddenConstraints?.get(name) || !same(value, other)) {
      return false;
    }
  }
  return true;
}

function preservesDefinition(original: Choice, joined: Choice): boolean {
  if (original === joined) return true;

  const atom = original.branches[0];
  const other = joined.branches[0];

  return (
    original.branches.length === 1 &&
    joined.branches.length === 1 &&
    atom?.kind === "scalar" &&
    other?.kind === "scalar" &&
    "literal" in atom &&
    sameLiteral(other, atom) &&
    atom.numberText === other.numberText
  );
}

export function invalidDefinition(
  struct: Struct,
  budget: Budget,
  depth: number,
  memo?: WeakMap<Atom, boolean>,
): [string, Choice] | undefined {
  if (struct.definitions === undefined) return undefined;

  const span = present(struct.sources[0]);
  for (const entry of struct.definitions) {
    budget.consume(span);
    if (struct.hiddenConstraints?.get(entry[0]) === "optional") continue;

    const possible = entry[1].branches.some(
      (branch) =>
        viable(branch, budget, depth + 1, memo) &&
        !conflictsAtPresentListConstraints(
          branch,
          (units) => {
            budget.consume(span, units);
          },
          depth + 1,
          true,
        ),
    );
    if (!possible) return entry;
  }
  return undefined;
}

export function missingHiddenRequirement(atom: Struct, budget: Budget): [string, Choice] | undefined {
  for (const [key, presence] of atom.hiddenConstraints ?? []) {
    budget.consume(present(atom.sources[0]));

    if (presence === "required") return [key, present(atom.definitions?.get(key))];
  }

  return undefined;
}

function hasLiveStringValidator(field: FieldValue | undefined): boolean {
  return field?.references?.some((reference) =>
    reference.operation === "scalarCall" && reference.plan.validator !== undefined && reference.plan.fixed === undefined,
  ) === true;
}

function preserveFixedStringValidators(field: FieldValue | undefined, budget: Budget): FieldValue | undefined {
  if (field === undefined) return undefined;

  const { value } = field;
  const span = present(value.sources[0]);
  const fixed = value.branches.some((branch) => {
    const tests = branch.kind === "scalar" ? branch.stringTests : undefined;
    budget.consume(span, 1 + (tests?.length ?? 0));

    return tests?.some((test) => "count" in test || "text" in test) === true;
  });
  if (!fixed) return field;

  const first = present(value.branches[0]);
  if (value.branches.length !== 1 || first.kind !== "scalar" || first.stringTests === undefined) {
    fail("unsupported", "A fixed string validator in a disjunction needs branch-local evaluation", span);
  }

  const { stringTests, ...original } = first;
  budget.consume(span, 2 * stringTests.length);
  const tests = stringTests.filter((test) => "count" in test || "text" in test);
  const remaining = stringTests.filter((test) => !("count" in test) && !("text" in test));
  const shape = remaining.length === 0 ? original : { ...original, stringTests: remaining };
  const reference: ScalarCallReference = {
    operation: "scalarCall",
    span,
    plan: {
      validator: present(tests[0]).kind,
      fixed: choice({ kind: "scalar", type: "string", stringTests: tests, sources: first.sources }),
      arguments: [],
    },
  };

  return {
    ...field,
    value: replaceBranches(value, [shape], new Map([[first, shape]]), budget),
    references: [...(field.references ?? []), reference],
  };
}

function structMeet(
  a: Struct,
  b: Struct,
  sources: readonly Span[],
  budget: Budget,
  depth: number,
  patternContext: boolean,
  shareClosure: boolean,
): Struct | undefined {
  let pendingGuards: Map<string, ConditionalGuard> | undefined;
  const fields = new Map<string, FieldValue>();
  const hasEllipsis = a.hasEllipsis || b.hasEllipsis;
  const sharedLeft = shareClosure && a.generatedClosure === true;
  const sharedRight = shareClosure && b.generatedClosure === true;
  const leftClosed = a.closed && !sharedLeft;
  const rightClosed = b.closed && !sharedRight;
  const closed = leftClosed || rightClosed || (!hasEllipsis && (sharedLeft || sharedRight));
  // Preserve universal patterns even when another operand supplies a closed
  // label set. An embedding can later lift that set and expose the pattern.
  const hasClosedLabels = (leftClosed && a.pattern === undefined) || (rightClosed && b.pattern === undefined);
  const selective =
    a.labelRules !== undefined ||
    b.labelRules !== undefined ||
    (hasClosedLabels && (a.pattern !== undefined || b.pattern !== undefined));
  for (const key of new Set([...a.fields.keys(), ...b.fields.keys()])) {
    const authoredLeft = a.fields.get(key);
    const authoredRight = b.fields.get(key);
    const left = hasLiveStringValidator(authoredRight)
      ? preserveFixedStringValidators(authoredLeft, budget)
      : authoredLeft;
    const right = hasLiveStringValidator(authoredLeft)
      ? preserveFixedStringValidators(authoredRight, budget)
      : authoredRight;
    const field = left ?? right;
    if (!field) {
      continue;
    }

    let presence = left && right ? withPresence(left.presence, right.presence) : field.presence;
    if (a.conditionalGuards?.has(key) === true || b.conditionalGuards?.has(key) === true) {
      const span = present(sources[0]);
      budget.consume(span);
      const pending = meetConditionalGuard(key, a, b, span, budget, depth + 1);
      presence = pending === undefined ? "regular" : "required";
      if (pending !== undefined) (pendingGuards ??= new Map()).set(key, pending);
    }

    if (
      selective
        ? (!left && !sharedLeft && !permitsLabel(a, key, budget)) ||
          (!right && !sharedRight && !permitsLabel(b, key, budget))
        : (!left && !a.pattern && leftClosed) || (!right && !b.pattern && rightClosed)
    ) {
      if (presence === "regular") {
        return undefined;
      }

      fields.set(key, { presence, value: { branches: [], sources: field.value.sources } });
      continue;
    }

    const va = left?.value ?? labelConstraint(key, a.pattern, a.labelRules, budget, depth + 1);
    const vb = right?.value ?? labelConstraint(key, b.pattern, b.labelRules, budget, depth + 1);
    const value = va && vb ? meet(va, vb, budget, depth + 1, patternContext || !left || !right, shareClosure) : field.value;
    const references =
      left?.references && right?.references
        ? [...left.references, ...right.references]
        : (left?.references ?? right?.references);
    if (value.branches.length === 0 && presence === "regular") {
      const alias = references?.find(
        (reference) => reference.operation === undefined && reference.closedDestination === true,
      );
      if (alias) {
        fail("unsupported", "A composite CUE alias with a closed destination needs shared closure", alias.span);
      }

      return undefined;
    }

    const defaultedGuard =
      left && right && (left.defaultedGuard !== undefined || right.defaultedGuard !== undefined)
        ? meet(left.defaultedGuard ?? left.value, right.defaultedGuard ?? right.value, budget, depth + 1, patternContext)
        : field.defaultedGuard;
    fields.set(key, {
      presence,
      value,
      ...(references ? { references } : {}),
      ...(defaultedGuard === undefined ? {} : { defaultedGuard }),
    });
  }
  let pattern: Choice | undefined;
  if (a.pattern && b.pattern) {
    pattern = meet(a.pattern, b.pattern, budget, depth + 1, true);
  } else if (selective || (!leftClosed && !rightClosed)) {
    pattern = a.pattern ?? b.pattern;
  } else if (leftClosed && !rightClosed) {
    pattern = a.pattern;
  } else if (rightClosed && !leftClosed) {
    pattern = b.pattern;
  }

  const nested =
    a.definitions || b.definitions ? combineDefinitions(a, b, budget, depth, present(sources[0])) : undefined;
  const scopes =
    a.lexicalScopes && b.lexicalScopes
      ? new Set([...a.lexicalScopes, ...b.lexicalScopes])
      : (a.lexicalScopes ?? b.lexicalScopes);
  if (a.lexicalScopes && b.lexicalScopes) {
    budget.consume(present(sources[0]), a.lexicalScopes.size + b.lexicalScopes.size);
  }

  const result: Struct = {
    kind: "struct",
    fields,
    pattern,
    closed,
    ...(closed && !leftClosed && !rightClosed ? { generatedClosure: true } : {}),
    ...(hasEllipsis ? { hasEllipsis: true } : {}),
    ...(pendingGuards === undefined ? {} : { conditionalGuards: pendingGuards }),
    ...(a.deferredConditionalFields || b.deferredConditionalFields ? { deferredConditionalFields: true } : {}),
    ...(a.recursivelyClosed || b.recursivelyClosed ? { recursivelyClosed: true } : {}),
    ...(a.generatedStruct || b.generatedStruct ? { generatedStruct: true } : {}),
    sources,
    ...nested,
    ...(scopes ? { lexicalScopes: scopes } : {}),
  };
  if (!selective) {
    return result;
  }

  const leftClosures = sharedLeft ? [] : a.labelClosures ?? (leftClosed && !a.pattern ? [labelClosure(a)] : []);
  const rightClosures = sharedRight ? [] : b.labelClosures ?? (rightClosed && !b.pattern ? [labelClosure(b)] : []);
  const labelRules = [...(a.labelRules ?? []), ...(b.labelRules ?? [])];
  const shared = { ...result, labelRules };
  const generatedLabels = closed && !hasEllipsis && (sharedLeft || sharedRight) && pattern === undefined
    ? [labelClosure(shared)] : [];
  budget.consume(
    present(sources[0]),
    labelRules.length + leftClosures.length + rightClosures.length + generatedLabels.length,
  );

  return {
    ...shared,
    labelClosures: [...leftClosures, ...rightClosures, ...generatedLabels],
  };
}

function meetConditionalGuard(
  name: string,
  a: Struct,
  b: Struct,
  span: Span,
  budget: Budget,
  depth: number,
): ConditionalGuard | undefined {
  const left = a.conditionalGuards?.get(name);
  const right = b.conditionalGuards?.get(name);
  const guard = present(left ?? right);
  const other = left === undefined ? a : b;
  const otherGuard = left === undefined ? undefined : right;
  const field = other.fields.get(name);
  if (field?.references !== undefined) {
    fail(
      "unsupported",
      "A CUE conditional field guard needs deferred reference resolution",
      present(field.value.sources[0]),
    );
  }

  const constraint =
    otherGuard?.domain ?? field?.value ?? labelConstraint(name, other.pattern, other.labelRules, budget, depth);
  if (constraint === undefined) return guard;

  const regular = guard.regular || otherGuard?.regular === true || field?.presence === "regular";
  const supplied = constraint.branches[0];
  if (
    otherGuard === undefined &&
    field?.presence === "regular" &&
    constraint.branches.length === 1 &&
    supplied?.kind === "scalar" &&
    "literal" in supplied
  ) {
    return undefined;
  }

  const domain =
    left === undefined
      ? meet(constraint, guard.domain, budget, depth)
      : meet(guard.domain, constraint, budget, depth);
  if (domain.branches.length === 0) return undefined;

  const first = present(domain.branches[0]);
  if (
    regular &&
    first.kind === "scalar" &&
    "literal" in first &&
    domain.branches.every(
      (atom) => atom.kind === "scalar" && atom.type === first.type && sameScalar(atom.literal, first.literal),
    )
  ) {
    return undefined;
  }

  if (
    guard.domain.groupedDefaultMarks === true ||
    constraint.groupedDefaultMarks === true ||
    domain.unresolvedDefaults === true
  ) {
    fail("unsupported", "Grouped defaults in a CUE conditional guard need branch-local evaluation", span);
  }

  return { domain, regular, ...(guard.ordered || otherGuard?.ordered ? { ordered: true } : {}) };
}

function listMeet(
  a: List,
  b: List,
  sources: readonly Span[],
  budget: Budget,
  depth: number,
  patternContext: boolean,
  shareClosure: boolean,
): List | undefined {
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

    // Element conflicts retain the list shape for operations such as len().
    prefix.push(meet(left, right, budget, depth + 1, patternContext, shareClosure));
  }
  const rest = a.rest && b.rest ? meet(a.rest, b.rest, budget, depth + 1, patternContext, shareClosure) : undefined;
  // A list conjunct supplies explicit list structure. Two slice-only
  // conjuncts still need CUE's deferred closure when moved into a definition.
  const sliceOrigin = a.sliceOrigin && b.sliceOrigin && (a.sliceOrigin.writtenList ? a.sliceOrigin : b.sliceOrigin);

  const bounds = intersectListLength(a.lengthBounds, b.lengthBounds);
  let contains = a.contains ?? b.contains;
  if (a.contains && b.contains) {
    const needles = new Map<string, ListNeedle>();
    for (const group of [a.contains, b.contains]) {
      for (const needle of group) {
        budget.consume(present(sources[0]), 1 + Math.ceil((needle.text?.length ?? 0) / 32));
        needles.set(needleIdentity(needle), needle);
      }
    }
    contains = [...needles.values()];
  }

  let matches = a.matches ?? b.matches;
  if (a.matches && b.matches) {
    budget.consume(present(sources[0]), a.matches.length + b.matches.length);
    matches = [...new Set([...a.matches, ...b.matches])];
  }

  return {
    kind: "list",
    prefix,
    rest,
    sources,
    ...(bounds ? { lengthBounds: bounds } : {}),
    ...(a.uniqueItems || b.uniqueItems ? { uniqueItems: true } : {}),
    ...(a.sortedStrings || b.sortedStrings ? { sortedStrings: true } : {}),
    ...(contains ? { contains } : {}),
    ...(matches ? { matches } : {}),
    ...(sliceOrigin ? { sliceOrigin } : {}),
    ...(a.generatedList || b.generatedList ? { generatedList: true } : {}),
  };
}

export function joinSources(a: readonly Span[], b: readonly Span[]): readonly Span[] {
  return [...new Set([...a, ...b])].slice(0, 16);
}

function meetAtom(a: Atom, b: Atom, budget: Budget, depth: number, patternContext: boolean, shareClosure: boolean): Atom | undefined {
  if (a === b) {
    return a;
  }

  if (a.kind === "scalar" && a.type === "any") {
    return b;
  }

  if (b.kind === "scalar" && b.type === "any") {
    return a;
  }

  if (a.kind === "recursive" && b.kind === "recursive") {
    if (a.definition === b.definition) return a;

    fail(
      "unsupported",
      "Combining different recursive CUE definitions needs a shared fixed point",
      present(a.sources[0]),
    );
  }

  if (a.kind === "recursive" && b.kind === "struct") {
    return meetAtom(present(recursiveBody(a).branches[0]), b, budget, depth, patternContext, shareClosure);
  }

  if (b.kind === "recursive" && a.kind === "struct") {
    return meetAtom(a, present(recursiveBody(b).branches[0]), budget, depth, patternContext, shareClosure);
  }

  const sources = joinSources(a.sources, b.sources);
  if (a.kind === "scalar" && b.kind === "scalar") {
    return scalarMeet(a, b, sources, budget);
  }

  if (a.kind === "struct" && b.kind === "struct") {
    return structMeet(a, b, sources, budget, depth, patternContext, shareClosure);
  }

  if (a.kind === "list" && b.kind === "list") {
    return listMeet(a, b, sources, budget, depth, patternContext, shareClosure);
  }

  return undefined;
}

export function viable(atom: Atom, budget: Budget, depth = 0, memo?: WeakMap<Atom, boolean>): boolean {
  const span = present(atom.sources[0]);
  budget.consume(span);
  if (depth > limits.depth) {
    fail("limit", "CUE value nesting limit exceeded", span);
  }

  const known = memo?.get(atom);
  if (known !== undefined) {
    return known;
  }

  let possible = true;
  if (atom.kind === "recursive") {
    const body = atom.definition.body?.branches[0];
    possible = body === undefined || viable(body, budget, depth + 1, memo);
  } else if (atom.kind === "struct") {
    possible = invalidDefinition(atom, budget, depth, memo) === undefined;
    for (const field of atom.fields.values()) {
      if (!possible) break;

      if (
        field.presence !== "optional" &&
        !field.value.branches.some((branch) => viable(branch, budget, depth + 1, memo))
      ) {
        possible = false;
        break;
      }
    }
  } else if (atom.kind === "list") {
    possible =
      (atom.rest === undefined
        ? !violatesPresentListLength(atom)
        : atom.lengthBounds === undefined ||
          atom.lengthBounds.withoutShape === true ||
          atom.prefix.length <= atom.lengthBounds.maximum) &&
      atom.prefix.every((item) => item.branches.some((branch) => viable(branch, budget, depth + 1, memo)));
    if (possible && atom.sortedStrings === true) {
      const result = authoredStringOrder(atom, (units) => {
        budget.consume(span, units);
        return true;
      });
      possible = !permanentStringConflict(atom, result);
    }

    if (possible && atom.uniqueItems === true) {
      const result = authoredUniqueness(atom, (units) => {
        budget.consume(span, units);
        return true;
      });
      possible = result.kind !== "duplicate" || result.stability !== keyStability.fixedScalar;
    }
  }

  memo?.set(atom, possible);
  return possible;
}

function sameLiteral(atom: Atom | undefined, expected: Constraint): boolean {
  return (
    atom?.kind === "scalar" && "literal" in atom && atom.type === expected.type && sameScalar(atom.literal, expected.literal)
  );
}

function literalDefault(value: Choice): Constraint | undefined {
  if (value.disjunctiveConjuncts?.marked === true) {
    return value.disjunctiveConjuncts.commonDefault;
  }

  const first = value.defaults?.[0];
  if (
    first?.kind === "scalar" &&
    "literal" in first &&
    value.defaults?.every((atom) => sameLiteral(atom, first)) === true
  ) {
    return first;
  }

  return undefined;
}

function flatDefaultGroups(
  value: Choice,
  budget: Budget,
  span: Span,
  scalar: boolean,
): readonly ReadonlySet<Atom>[] | undefined {
  if (
    value.patternDefaults !== undefined ||
    value.groupedDefaultMarks === true ||
    value.nestedDefaults === true ||
    value.unresolvedDefaults === true ||
    value.unresolvedListDefaults === true ||
    value.pendingListDefaults !== undefined
  ) {
    return undefined;
  }

  if (value.conjunctDefaultGroups !== undefined) return value.conjunctDefaultGroups;

  if (value.disjunctiveConjuncts?.marked === true || value.conjoinedDefaults !== undefined) return undefined;

  budget.consume(span, value.branches.length + (value.defaults?.length ?? 0));
  const first = value.branches[0];
  if (value.defaults === undefined && value.branches.length === 1 && first?.kind === "scalar" && first.type === "any") {
    return [];
  }

  if (scalar) {
    if (!value.branches.every((atom) => atom.kind === "scalar" && atom.labelTerms === undefined)) return undefined;
  } else if (!value.branches.every((atom) => atom.kind === "struct" && atom.conditionalGuards === undefined)) {
    return undefined;
  }

  return value.defaults === undefined ? [] : [new Set(value.defaults)];
}

function hardScalarFilter(value: Choice): boolean {
  const atom = value.branches[0];

  return value.branches.length === 1 && atom?.kind === "scalar" && atom.labelTerms === undefined &&
    value.defaults === undefined && value.conjoinedDefaults === undefined && value.groupedDefaultMarks !== true &&
    value.scalarAlternativePlan === undefined && value.unresolvedDefaults !== true;
}

function replayScalarAlternatives(
  plan: ScalarAlternativePlan,
  extra: Choice,
  sources: readonly Span[],
  budget: Budget,
  depth: number,
): Choice {
  budget.scalarDefaultReplays++;
  const filter = plan.filter === undefined ? extra : meet(plan.filter, extra, budget, depth + 1);
  if (filter.branches.length === 0) return { branches: [], sources };

  function* alternatives(): Generator<Alternative> {
    for (const alternative of plan.alternatives) {
      budget.consume(alternative.span);
      yield { ...alternative, value: meet(alternative.value, filter, budget, depth + 1) };
    }
  }

  const narrowed = combineAlternatives(alternatives(), plan.hasMarks, sources, budget);
  const scalarAlternativePlan = { ...plan, filter };
  const first = narrowed.branches[0];
  if (narrowed.branches.length > 1 && first?.kind === "scalar" && "literal" in first) {
    const span = present(sources[0]);
    const sameValue = narrowed.branches.every((branch) =>
      branch.kind === "scalar" &&
      branch.numberText === first.numberText && branch.derivedNumberSpelling === first.derivedNumberSpelling &&
      sameAlternative(first, branch, budget, span, "constraints", depth),
    );
    if (sameValue) {
      // Distinct products can converge to the same concrete value. Operand
      // readers must see it as concrete, including during JSON Final.
      const provenance = narrowed.branches.reduce((all, branch) => joinSources(all, branch.sources), sources);
      return { ...choice({ ...first, sources: provenance }), scalarAlternativePlan };
    }
  }

  return { ...narrowed, scalarAlternativePlan };
}

function hardStructFilter(atom: Atom | undefined, budget: Budget, depth: number): boolean {
  if (atom?.kind !== "struct" || atom.conditionalGuards !== undefined || atom.definitions !== undefined ||
    atom.pattern !== undefined || atom.labelRules !== undefined || atom.labelClosures !== undefined ||
    atom.hiddenConstraints !== undefined || atom.lexicalScopes !== undefined) return false;

  const span = present(atom.sources[0]);
  if (depth > limits.depth) fail("limit", "CUE struct refinement exceeds the nesting limit", span);

  for (const field of atom.fields.values()) {
    budget.consume(span);
    if (field.references !== undefined || !hardProductFilter(field.value, budget, depth + 1)) return false;
  }

  return true;
}

function hardProductFilter(value: Choice, budget: Budget, depth: number): boolean {
  if (hardScalarFilter(value)) return true;

  return value.branches.length === 1 && value.structuralAlternativePlan === undefined && value.defaults === undefined &&
    value.unresolvedDefaults !== true && hardStructFilter(value.branches[0], budget, depth);
}

function replayStructuralAlternatives(
  plan: StructuralAlternativePlan,
  filter: Choice,
  sources: readonly Span[],
  budget: Budget,
  depth: number,
): Choice {
  function* alternatives(): Generator<Alternative> {
    for (const alternative of plan.alternatives) {
      budget.consume(alternative.span);
      yield { ...alternative, value: meet(alternative.value, filter, budget, depth + 1) };
    }
  }

  return combineAlternatives(alternatives(), plan.hasMarks, sources, budget);
}

interface AlternativeProduct {
  readonly left: Atom;
  readonly right: Atom;
  readonly result: Atom;
}

function compareReplayedProducts(
  products: readonly AlternativeProduct[],
  budget: Budget,
  span: Span,
  depth: number,
  replayed: boolean,
  recovering: boolean,
  crossing: boolean,
  crossedFilter: "left" | "right" | undefined,
  unprovedCrossing: boolean,
): { substitutions: ReadonlyMap<Atom, Atom>; crossed: ReadonlyMap<Atom, Atom>; separated: boolean } {
  const substitutions = new Map<Atom, Atom>();
  const crossed = new Map<Atom, Atom>();
  let separated = false;
  for (const [index, first] of products.entries()) {
    for (let next = index + 1; next < products.length; next++) {
      const other = present(products[next]);
      budget.consume(span);
      const sameLeft = first.left === other.left;
      const sameRight = first.right === other.right;
      if (!sameLeft && !sameRight) continue;

      const sameConstraints = sameAlternative(first.result, other.result, budget, span, "constraints", depth);
      if (sameConstraints && !recovering && crossedFilter === undefined) continue;

      if (unprovedCrossing && sameRight && !sameConstraints && first.result.kind === "struct" &&
        other.result.kind === "struct" && sameAlternative(first.result, other.result, budget, span, "partialProducts", depth)) {
        separated = true;
        continue;
      }

      if (
        ((sameRight && (crossing || crossedFilter === "right")) || (sameLeft && crossedFilter === "left")) &&
        first.result.kind === "struct" && other.result.kind === "struct" &&
        sameAlternative(first.result, other.result, budget, span, "crossedProducts", depth)
      ) {
        if (!crossed.has(other.result)) crossed.set(other.result, crossed.get(first.result) ?? first.result);
      } else if (
        first.result.kind === "struct" && other.result.kind === "struct" &&
        sameAlternative(first.result, other.result, budget, span, "orderedProducts", depth)
      ) {
        if (!substitutions.has(other.result)) {
          substitutions.set(other.result, substitutions.get(first.result) ?? first.result);
        }
      } else if (!sameConstraints && replayed && (
        (sameLeft && sameAlternative(first.right, other.right, budget, span, "declaredFields", depth)) ||
        (sameRight && sameAlternative(first.left, other.left, budget, span, "declaredFields", depth)) ||
        sameAlternative(first.result, other.result, budget, span, "declaredFields", depth)
      )) {
        separated = true;
      }
    }
  }

  return { substitutions, crossed, separated };
}

function collapseEquivalentProducts(
  value: Choice,
  substitutions: ReadonlyMap<Atom, Atom> | undefined,
  budget: Budget,
  retainHistory = true,
): Choice {
  if (substitutions === undefined || substitutions.size === 0) return value;

  const replacements = new Map<Atom, Atom>();
  const sources = new Map<Atom, readonly Span[]>();
  const span = present(value.sources[0]);
  for (const branch of value.branches) {
    budget.consume(span);
    const representative = substitutions.get(branch) ?? branch;
    sources.set(representative, joinSources(sources.get(representative) ?? [], branch.sources));
  }

  const survivors = new Map<Atom, Atom>();
  for (const [branch, combinedSources] of sources) {
    budget.consume(span);
    survivors.set(branch, { ...branch, sources: combinedSources });
  }

  for (const branch of value.branches) {
    const representative = substitutions.get(branch) ?? branch;
    replacements.set(branch, present(survivors.get(representative)));
  }

  const normalized = replaceBranches(value, [...survivors.values()], replacements, budget);

  return {
    ...normalized,
    ...(retainHistory ? { structuralProductHistory: value } : { crossedProducts: true }),
    ...(normalized.defaults === undefined ? {} : { defaults: [...new Set(normalized.defaults)] }),
    ...(normalized.lastMarked === undefined ? {} : { lastMarked: [...new Set(normalized.lastMarked)] }),
  };
}

function collapsePartialStructs(value: Choice, budget: Budget, depth: number): Choice {
  const span = present(value.sources[0]);
  const substitutions = new Map<Atom, Atom>();
  for (const [index, branch] of value.branches.entries()) {
    if (substitutions.has(branch)) continue;

    for (let next = index + 1; next < value.branches.length; next++) {
      const other = present(value.branches[next]);
      budget.consume(span);
      if (!substitutions.has(other) && sameAlternative(branch, other, budget, span, "partialProducts", depth)) {
        substitutions.set(other, branch);
      }
    }
  }

  return collapseEquivalentProducts(value, substitutions, budget, false);
}

export function meet(a: Choice, b: Choice, budget: Budget, depth = 0, fromPattern = false, shareClosure = false): Choice {
  if (a === b) {
    return a;
  }

  // A later conjunct can distinguish alternatives whose ordered values
  // coincided under an earlier constraint. Replay the original products.
  const replayedProducts = a.structuralProductHistory !== undefined || b.structuralProductHistory !== undefined;
  a = a.structuralProductHistory ?? a;
  b = b.structuralProductHistory ?? b;
  const sources = joinSources(a.sources, b.sources);
  const branches: Atom[] = [];
  const span = present(sources[0]);
  if (depth > limits.depth) {
    fail("limit", "CUE unification nesting limit exceeded", span);
  }

  if (a.branches.length * b.branches.length > limits.alternatives) {
    fail("limit", "CUE disjunction product exceeds the alternative limit", span);
  }

  const patternContext = fromPattern || a.patternDefaults !== undefined || b.patternDefaults !== undefined;
  const crossingFilters = !patternContext && a.branches.length > 1 && b.branches.length > 1 &&
    b.branches.every((branch) => hardStructFilter(branch, budget, depth));
  const crossing = crossingFilters &&
    a.branches.every((branch) => branch.kind === "struct" && finiteStructProduct(branch, budget, depth));
  // CUE compares the left alternatives while their finite field disjunctions are pending.
  // Keep the first partial struct and transfer marks before applying the right filters.
  if (crossing) a = collapsePartialStructs(a, budget, depth);

  const hasAlternatives = a.branches.length > 1 || b.branches.length > 1;
  if (!patternContext) {
    if (a.structuralAlternativePlan !== undefined && hardProductFilter(b, budget, depth)) {
      return replayStructuralAlternatives(a.structuralAlternativePlan, b, sources, budget, depth);
    }

    if (b.structuralAlternativePlan !== undefined && hardProductFilter(a, budget, depth)) {
      return replayStructuralAlternatives(b.structuralAlternativePlan, a, sources, budget, depth);
    }
  }

  const hasScalarPlan = a.scalarAlternativePlan !== undefined || b.scalarAlternativePlan !== undefined;
  if (hasScalarPlan && !patternContext) {
    if (a.scalarAlternativePlan !== undefined && hardScalarFilter(b)) {
      return replayScalarAlternatives(a.scalarAlternativePlan, b, sources, budget, depth);
    }

    if (b.scalarAlternativePlan !== undefined && hardScalarFilter(a)) {
      return replayScalarAlternatives(b.scalarAlternativePlan, a, sources, budget, depth);
    }
  }

  const trackGroups = !patternContext &&
    (a.conjunctDefaultGroups !== undefined || b.conjunctDefaultGroups !== undefined ||
      (hasAlternatives && (a.defaults !== undefined || b.defaults !== undefined)));
  const scalarGroups = trackGroups &&
    (budget.retainScalarDefaultGroups || a.conjunctDefaultGroups !== undefined || b.conjunctDefaultGroups !== undefined) &&
    a.branches.every((atom) => atom.kind === "scalar") && b.branches.every((atom) => atom.kind === "scalar");
  const leftGroups = trackGroups ? flatDefaultGroups(a, budget, span, scalarGroups) : undefined;
  const rightGroups = trackGroups ? flatDefaultGroups(b, budget, span, scalarGroups) : undefined;
  const groupCount = (leftGroups?.length ?? 0) + (rightGroups?.length ?? 0);
  const groups = leftGroups !== undefined && rightGroups !== undefined && groupCount > 0 && (scalarGroups || groupCount <= 2)
    ? Array.from({ length: groupCount }, () => new Set<Atom>())
    : undefined;
  const preferences: { result: Atom; left: boolean; right: boolean }[] = [];
  let leftSurvives = false;
  let rightSurvives = false;
  let unresolvedListDefaults = a.unresolvedListDefaults === true || b.unresolvedListDefaults === true;
  let pendingListDefaults: Atom[] | undefined;
  const replaysBefore = budget.scalarDefaultReplays;
  const products: AlternativeProduct[] | undefined = hasAlternatives && !patternContext &&
    (a.branches.some((atom) => atom.kind !== "scalar") || b.branches.some((atom) => atom.kind !== "scalar"))
    ? []
    : undefined;
  for (const left of a.branches) {
    for (const right of b.branches) {
      budget.consume(span);
      const result = meetAtom(left, right, budget, depth, patternContext, shareClosure);
      if (!result || (hasAlternatives && !viable(result, budget, depth))) {
        continue;
      }

      if (hasAlternatives && definitionNeedsBranchEvaluation(result, budget, depth)) {
        fail(
          "unsupported",
          "A nested CUE definition introduced in a disjunction requires branch-local evaluation",
          span,
        );
      }

      // Keep each product separate when multiple pairs produce the same atom.
      const pending = a.pendingListDefaults?.includes(left) === true || b.pendingListDefaults?.includes(right) === true;
      const branch = a.defaults || b.defaults || pending || groups !== undefined ? { ...result } : result;
      if (pending) {
        if (
          conflictsAtPresentListConstraints(branch, (units) => {
            budget.consume(span, units);
          })
        ) {
          (pendingListDefaults ??= []).push(branch);
        } else {
          unresolvedListDefaults = true;
        }
      }

      branches.push(branch);
      products?.push({ left, right, result: branch });
      if (groups !== undefined && leftGroups !== undefined && rightGroups !== undefined) {
        budget.consume(span, groups.length);
        for (const [index, group] of leftGroups.entries()) {
          if (group.has(left)) present(groups[index]).add(branch);
        }

        for (const [index, group] of rightGroups.entries()) {
          if (group.has(right)) present(groups[leftGroups.length + index]).add(branch);
        }
      }

      if (a.defaults || b.defaults) {
        const leftPreferred = a.defaults?.includes(left) ?? false;
        const rightPreferred = b.defaults?.includes(right) ?? false;
        leftSurvives ||= leftPreferred || (a.lastMarked?.includes(left) ?? false);
        rightSurvives ||= rightPreferred;
        preferences.push({ result: branch, left: leftPreferred, right: rightPreferred });
      }
    }
  }

  const nestedPattern = patternContext && (a.nestedDefaults === true || b.nestedDefaults === true);
  const needsScalarReplay = hasScalarPlan && !patternContext && hasAlternatives &&
    (budget.retainScalarDefaultGroups || a.scalarAlternativePlan?.filter !== undefined || b.scalarAlternativePlan?.filter !== undefined) &&
    branches.every((atom) => atom.kind === "scalar");
  const recovering = a.separatedScalarDefaults === true || b.separatedScalarDefaults === true;
  let crossedFilter: "left" | "right" | undefined;
  if (a.crossedProducts === true && hardProductFilter(b, budget, depth)) crossedFilter = "right";

  if (b.crossedProducts === true && hardProductFilter(a, budget, depth)) crossedFilter = "left";

  const comparison = products !== undefined
    ? compareReplayedProducts(
      products, budget, span, depth, replaysBefore !== budget.scalarDefaultReplays, recovering, crossing, crossedFilter,
      crossingFilters && !crossing,
    )
    : undefined;
  // Products sharing a single opposing conjunct can be compared in order.
  // Crossing two disjunctions has additional preference groups to resolve.
  const crossingProducts = a.branches.length > 1 && b.branches.length > 1 &&
    (replayedProducts || (comparison?.substitutions.size ?? 0) > 0);
  const first = branches[0];
  const recoverable = recovering && first !== undefined &&
    branches.every((branch) => branch === first || comparison?.substitutions.get(branch) === first);
  const stillSeparated = (crossingProducts || recovering) && !recoverable &&
    first !== undefined && branches.some((branch) =>
      !sameAlternative(first, branch, budget, span, "constraints", depth),
    );
  const separatesStructuralAlternatives = stillSeparated || comparison?.separated === true;
  const crossed = comparison?.crossed;
  const hasCrossed = crossed !== undefined && crossed.size > 0;
  const ordered = stillSeparated ? undefined : comparison?.substitutions;
  const substitutions = hasCrossed ? crossed : ordered;
  const unresolved =
    needsScalarReplay ||
    (a.unresolvedDefaults === true && a.separatedScalarDefaults !== true) ||
    (b.unresolvedDefaults === true && b.separatedScalarDefaults !== true) ||
    (a.branches.length > 1 && b.nestedDefaults === true) ||
    (nestedPattern && a.branches.length > 1 && b.branches.length > 1);
  const conjunctCount = Math.min(
    3,
    (a.branches.length > 1 ? (a.disjunctiveConjuncts?.count ?? 1) : 0) +
      (b.branches.length > 1 ? (b.disjunctiveConjuncts?.count ?? 1) : 0),
  );
  const leftMarked =
    a.defaults !== undefined || a.disjunctiveConjuncts?.marked === true || a.patternDefaults === "marked";
  const rightMarked =
    b.defaults !== undefined || b.disjunctiveConjuncts?.marked === true || b.patternDefaults === "marked";
  const marked = leftMarked || rightMarked;
  const hasLeftPreference = leftMarked || a.conjoinedDefaults !== undefined;
  const hasRightPreference = rightMarked || b.conjoinedDefaults !== undefined;
  let conjoinedDefaults: Choice["conjoinedDefaults"];
  if (
    a.conjoinedDefaults === "competing" ||
    b.conjoinedDefaults === "competing" ||
    (hasLeftPreference && hasRightPreference)
  ) {
    conjoinedDefaults = "competing";
  } else if (hasLeftPreference || hasRightPreference) {
    conjoinedDefaults = "filtered";
  }

  let commonDefault: Constraint | undefined;
  if (conjunctCount > 1 && marked) {
    const leftDefault = literalDefault(a);
    const rightDefault = literalDefault(b);
    if (!leftMarked) {
      commonDefault = rightDefault;
    } else if (!rightMarked || (leftDefault && sameLiteral(rightDefault, leftDefault))) {
      commonDefault = leftDefault;
    }
  }

  const literalDefaultClauses = joinLiteralDefaultClauses(a, b);
  let resolvedDefaults: readonly Atom[] | undefined;
  let patternDefaults: Choice["patternDefaults"];
  if (patternContext) {
    // When three or more disjunctive conjuncts interact through a wildcard,
    // folded choices alone cannot recover the branch-local preferences.
    const ambiguous =
      a.patternDefaults === "ambiguous" ||
      b.patternDefaults === "ambiguous" ||
      (marked && commonDefault === undefined && conjunctCount >= 3);
    patternDefaults = marked ? "marked" : "unmarked";
    if (ambiguous) {
      patternDefaults = "ambiguous";
      if (branches.length > 1 && literalDefaultClauses && !unresolved && !unresolvedListDefaults) {
        resolvedDefaults = resolveLiteralDefaults(
          literalDefaultClauses,
          branches,
          (literal, filter) => {
            budget.consume(span);
            return scalarMeet(literal, filter, sources, budget) !== undefined;
          },
          budget,
          span,
        );
        if (resolvedDefaults !== undefined) patternDefaults = "marked";
      }
    }
  }

  const importClosure =
    a.importClosure === "shallow" ||
    a.importClosure === "merged" ||
    b.importClosure === "shallow" ||
    b.importClosure === "merged"
      ? "merged"
      : (a.importClosure ?? b.importClosure);
  const combined: Choice = {
    sources,
    branches,
    ...(a.foldMayDefer || b.foldMayDefer ? { foldMayDefer: true } : {}),
    ...(a.crossedProducts || b.crossedProducts ? { crossedProducts: true } : {}),
    ...(importClosure !== undefined && branches.some((atom) => atom.kind !== "scalar") ? { importClosure } : {}),
    ...(unresolved || separatesStructuralAlternatives ? { unresolvedDefaults: true } : {}),
    ...(separatesStructuralAlternatives && !unresolved ? { separatedScalarDefaults: true } : {}),
    ...(conjoinedDefaults === undefined ? {} : { conjoinedDefaults }),
    ...(pendingListDefaults ? { pendingListDefaults } : {}),
    ...(unresolvedListDefaults && branches.length > 1 ? { unresolvedListDefaults: true } : {}),
    ...(literalDefaultClauses !== undefined ? { literalDefaultClauses } : {}),
    ...(patternDefaults !== undefined ? { patternDefaults } : {}),
    ...(nestedPattern ? { nestedDefaults: true } : {}),
    ...(a.groupedDefaultMarks || b.groupedDefaultMarks ? { groupedDefaultMarks: true } : {}),
    ...(groups === undefined || (scalarGroups && groups.length > 2) ? {} : { conjunctDefaultGroups: groups }),
    ...(branches.length > 1 && conjunctCount > 1
      ? { disjunctiveConjuncts: { count: conjunctCount, marked, ...(commonDefault ? { commonDefault } : {}) } }
      : {}),
  };

  if (resolvedDefaults !== undefined) {
    return resolvedDefaults.length > 0 ? { ...combined, defaults: resolvedDefaults } : combined;
  }

  if (scalarGroups && groups !== undefined) {
    if (groups.length > 2) {
      // Further preferences can interact in a different order. Keep the
      // union available for validation or an explicit value at this field.
      return { ...combined, unresolvedDefaults: true };
    }

    // Each preference is active only when one of its marked branches survives.
    // Keep the groups after they disagree because a later constraint can prune one.
    const active = groups.filter((group) => group.size > 0);
    if (active.length === 0) return combined;

    budget.consume(span, branches.length * active.length);
    const defaults = branches.filter((branch) => active.every((group) => group.has(branch)));
    return defaults.length === 0 ? combined : { ...combined, defaults };
  }

  // The most recent disjunction can keep a marked branch alive even when the
  // accumulated conjunction has no default for that branch.
  if (!leftSurvives && !rightSurvives) {
    return collapseEquivalentProducts(combined, substitutions, budget, !hasCrossed);
  }

  const defaults = preferences
    .filter(({ left, right }) => (!leftSurvives || left) && (!rightSurvives || right))
    .map(({ result }) => result);
  const lastMarked = preferences.filter(({ right }) => right).map(({ result }) => result);
  return collapseEquivalentProducts({ ...combined, defaults, lastMarked }, substitutions, budget, !hasCrossed);
}
