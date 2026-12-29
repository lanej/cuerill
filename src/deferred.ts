import { combineAlternatives } from "./disjunction.js";
import { memberName } from "./field-name.js";
import { CueBytes } from "./bytes.js";
import { isNumeric, sameScalar } from "./numeric.js";
import { DataReader, inputSpan } from "./data.js";
import { marshalJsonText } from "./json-marshal.js";
import { interpolateArithmetic, interpolationScalar, invalidInterpolationValue, literalInterpolation, renderInterpolation } from "./interpolation.js";
import type { InterpolationPart } from "./interpolation.js";
import { concreteOperand } from "./concrete.js";
import { matchOperator, scalarSource } from "./comparison.js";
import type { ComparisonOperand } from "./comparison.js";
import { authoredNumber, exactNumber } from "./arithmetic.js";
import {
  arithmeticIndexKey,
  arithmeticResult,
  arithmeticScalar,
  arithmeticSource,
  concreteArithmeticOperand,
  incompleteArithmetic,
  integerArithmeticCount,
  invalidArithmeticOperand,
  runArithmetic,
  runFinalArithmetic,
  scalarArithmeticOperand,
} from "./arithmetic-plan.js";
import type { ArithmeticExpression, ArithmeticInput, ArithmeticStep, ArithmeticValue, FinalArithmeticInput } from "./arithmetic-plan.js";
import { CueError, fail, limits, present } from "./ast.js";
import type { Diagnostic, ErrorCode, Path, RegexOperator, Span } from "./ast.js";
import { incompletePredicate, mapPredicateOperands, runFinalPredicate, runPredicate } from "./predicate.js";
import { sameAlternative } from "./equivalence.js";
import { discriminator, guardDiscriminator } from "./discriminator.js";
import { oppositeBound } from "./conditional.js";
import {
  classifyCallArgument,
  invalidCallArgument,
  pendingCallArgument,
  unresolvedCallArgument,
} from "./call-argument.js";
import type { CallArgument, CallArgumentKind } from "./call-argument.js";
import {
  arithmeticCallArgument,
  concreteScalarArguments,
  isNestedScalarCall,
  resolveScalarArgument,
  resolveScalarArguments,
  resolveScalarInvocation,
  visitScalarCallSources,
} from "./scalar-call.js";
import type { NestedScalarCall, ScalarArgumentReaders, ScalarCallArgument } from "./scalar-call.js";
import { decodeJson, jsonDocumentValue } from "./json-document.js";
import { createStringTest, joinCueList, joinStringValues, stringListItemType, stringListValue } from "./stdlib-strings.js";
import { RegexCompileError } from "./re2-syntax.js";
import { listMembershipConstraint } from "./list-equality.js";
import { checkListTransformOutput, transformLiveList } from "./stdlib-list.js";
import { reduceLiveNumericList } from "./stdlib-list-numeric.js";
import { hasListTests } from "./list-constraints.js";
import { listLengthConstraint, listLengthRange } from "./list-length.js";
import { stringOrderWork } from "./ordering.js";
import { builtinLength, builtinOperand, fixedLength } from "./builtins.js";
import {
  activateConditionalDefaults,
  bound,
  regexBound,
  Budget,
  capturedNestedDefinitions,
  fieldReferenceSteps,
  choice,
  closeLabels,
  inheritsListClosure,
  isBoundReference,
  isComputationReference,
  joinSources,
  labelConstraint,
  liveNestedDefinitions,
  meet,
  permitsLabel,
  presentOperandBranches,
  replaceBranches,
  sameFieldReference,
  viable,
} from "./value.js";
import type {
  PredicateReference,
  PathReference,
  IndexKey,
  IndexedStep,
  AliasReference,
  Atom,
  BoundReference,
  Choice,
  Constraint,
  DirectReference,
  FieldReference,
  FieldValue,
  InterpolationReference,
  JsonDecodeReference,
  JsonMarshalReference,
  Kind,
  LengthReference,
  ListValidatorReference,
  ListSliceReference,
  StringListReference,
  StringJoinReference,
  StringJoinInput,
  NumericReductionReference,
  ListTransformReference,
  ListTransformStep,
  ComputationReference,
  ComprehensionReference,
  OperandReference,
  ScalarCallReference,
  ScalarChoicePlan,
  ScalarChoiceReference,
  Struct,
} from "./value.js";

// Preparation visits arbitrary pattern fields and open-list elements before
// their concrete labels or indexes exist. Neither can prove a required path.
const patternField = -1;
const openListItem = -2;
interface PendingIndex {
  readonly pending: true;
  readonly value?: Choice;
}

const pendingIndexKey = Symbol("pending CUE index key");

class IndexedProof {
  readonly suffixes = new Map<string | number | typeof pendingIndexKey, IndexedProof>();
  inspected = false;
  value: Choice | undefined;
}

function diagnosticPath(path: Path): Path {
  return path.map((key) => {
    if (key === patternField) return "[pattern]";

    return key === openListItem ? "[list item]" : key;
  });
}

function reject(code: ErrorCode, message: string, path: Path, sources: readonly Span[]): never {
  throw new CueError({ code, message, path: diagnosticPath(path), sources });
}

class IncompleteBound extends CueError {
  constructor(
    readonly receiver: Struct,
    message: string,
    path: Path,
    span: Span,
  ) {
    super({ code: "incomplete", message, path: diagnosticPath(path), sources: [span] });
  }
}

class IncompleteGuard extends CueError {}

export class ListCallIndexPhaseError extends CueError {}

class UnresolvedFinalSource extends CueError {}

class MissingLexicalSource extends CueError {}

export interface CaptureFrame {
  readonly atom: Struct;
  readonly input: unknown;
  readonly level: number;
  readonly parent: CaptureFrame | undefined;
}

export function hasCapturedDefinitions(atom: Struct): boolean {
  for (const [key, value] of atom.definitions ?? []) {
    if (atom.hiddenConstraints?.has(key) !== true && capturedNestedDefinitions.has(value)) return true;
  }

  return false;
}

function boundType(atom: Atom): "number" | "string" | "bytes" | undefined {
  if (atom.kind !== "scalar") return undefined;

  if (atom.type === "string" || atom.type === "bytes") return atom.type;

  return atom.type === "int" || atom.type === "float" || atom.type === "number" ? "number" : undefined;
}

function hasConditionalGuard(value: Choice, budget: Budget, depth: number): boolean {
  const span = present(value.sources[0]);
  budget.consume(span);
  if (depth > limits.depth) fail("limit", "CUE list matching nesting limit exceeded", span);

  const nested = (child: Choice) => hasConditionalGuard(child, budget, depth + 1);

  return value.branches.some((branch) => {
    budget.consume(span);
    if (branch.kind === "list") {
      return branch.prefix.some(nested) || (branch.rest !== undefined && nested(branch.rest));
    }

    if (branch.kind !== "struct") return false;

    if (branch.conditionalGuards !== undefined || (branch.pattern !== undefined && nested(branch.pattern))) return true;

    for (const field of branch.fields.values()) {
      if (nested(field.value)) return true;
    }

    return branch.labelRules?.some((rule) => nested(rule.value)) === true;
  });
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

interface CompositeCopy {
  copiesStruct: boolean;
  unsupportedShape: boolean;
  unresolvedStructural: boolean;
}

interface Source {
  readonly value: Choice;
  readonly path: Path;
  readonly parent: StructFrame;
  readonly mayBeAbsent: boolean;
  readonly pendingFinal?: true;
  readonly computedMarshalSource?: true;
  readonly projected?: true;
  readonly pendingIndex?: true;
}

interface UntaggedAlternatives {
  readonly path: Path;
  readonly branches: readonly Atom[];
  current: Atom;
}

function externalArithmeticSpelling(atom: Constraint): string | undefined {
  return typeof atom.literal === "number" && atom.sources.includes(inputSpan)
    ? interpolationScalar(atom.literal, inputSpan)
    : undefined;
}

class DeferredFields {
  private readonly viability = new WeakMap<Atom, boolean>();
  private readonly occurrences = new Occurrence();
  private activeFields = 0;
  private activatedGuards: WeakMap<Choice, Choice> | undefined;
  private alternativeDepth = 0;
  private readonly untagged: UntaggedAlternatives[] = [];
  private pendingFinalFields?: WeakSet<FieldValue>;
  private finalPendingCount = 0;
  private inspectNamedConstraints = false;
  private rootAlternativeInspection?: { allSurvivorsPending: boolean };
  private readonly indexProofs = new WeakMap<Atom, Map<number, IndexedProof>>();

  constructor(
    private readonly requireConcrete: boolean,
    private readonly finalValidation = false,
    private readonly budget = new Budget(),
    private readonly requireFields = finalValidation,
    private inspectingDefinition = false,
  ) {}

  inspectFinal(value: Choice, named: boolean): { value: Choice; allRootArmsPending: boolean } {
    this.inspectNamedConstraints = named;
    // Guard-generated arms belong to a single authored struct. JSON validation
    // already checks their selector defaults independently of authored disjunctions.
    if (
      value.branches.length > 1 &&
      value.branches.every((branch) => branch.kind === "struct" && branch.conditionalGuards === undefined)
    ) {
      this.rootAlternativeInspection = { allSurvivorsPending: true };
    }

    const resolved = this.resolve(value, []);

    return {
      value: resolved,
      allRootArmsPending:
        resolved.branches.length > 0 && this.rootAlternativeInspection?.allSurvivorsPending === true,
    };
  }

  readForClose(atom: Struct): Struct {
    return this.copyCloseStruct(this.frame(atom, [], undefined), atom.lexicalScopes, 0);
  }

  private copyCloseStruct(frame: StructFrame, rootScopes: ReadonlySet<symbol> | undefined, depth: number): Struct {
    const { atom, path } = frame;
    const span = present(atom.sources[0]);
    if (hasCapturedDefinitions(atom)) {
      return reject("unsupported", "close() materialization needs the original receiver for a nested definition", path, [span]);
    }

    const fields = new Map<string, FieldValue>();
    let changed = false;
    for (const [name, field] of atom.fields) {
      this.budget.consume(span);
      const at = [...path, name];
      const read = depth === 0
        ? field.presence === "regular"
        : this.readsCloseRoot(field.references, rootScopes, at);
      const result = read ? this.field(frame, name, field) : field;
      if (read && result.references !== undefined) {
        return reject("unsupported", "close() materialization needs later resolution of a copied field", at, result.value.sources);
      }

      const value = depth === 0 && field.presence !== "regular"
        ? result.value
        : this.copyCloseValue(result.value, at, frame, rootScopes, depth + 1);
      const copied = value === result.value ? result : { ...result, value };
      fields.set(name, copied);
      changed ||= copied !== field;
    }

    const pattern = depth > 0 && atom.pattern !== undefined
      ? this.copyCloseValue(atom.pattern, [...path, patternField], frame, rootScopes, depth + 1)
      : atom.pattern;
    const labelRules = depth > 0 ? atom.labelRules?.map((rule) => {
      const value = this.copyCloseValue(rule.value, [...path, patternField], frame, rootScopes, depth + 1);
      return value === rule.value ? rule : { ...rule, value };
    }) : atom.labelRules;
    changed ||= labelRules?.some((rule, index) => rule !== atom.labelRules?.[index]) === true;

    return changed || pattern !== atom.pattern
      ? { ...atom, fields, pattern, ...(labelRules === undefined ? {} : { labelRules }) }
      : atom;
  }

  private copyCloseValue(
    value: Choice,
    path: Path,
    parent: StructFrame,
    rootScopes: ReadonlySet<symbol> | undefined,
    depth: number,
  ): Choice {
    const span = present(value.sources[0]);
    this.budget.consume(span, 1 + value.branches.length);
    if (depth > limits.depth) {
      return reject("limit", "CUE close() materialization exceeds the nesting limit", path, value.sources);
    }

    // Preserve the nested receiver's choices. Only its reads of the copied
    // outer receiver are evaluated now.
    let replacements: Map<Atom, Atom> | undefined;
    for (const atom of value.branches) {
      let copied = atom;
      if (atom.kind === "struct") {
        copied = this.copyCloseStruct(this.frame(atom, path, parent), rootScopes, depth);
      } else if (atom.kind === "list") {
        const prefix = atom.prefix.map((item, index) => this.copyCloseValue(item, [...path, index], parent, rootScopes, depth + 1));
        const rest = atom.rest && this.copyCloseValue(atom.rest, [...path, openListItem], parent, rootScopes, depth + 1);
        if (rest !== atom.rest || prefix.some((item, index) => item !== atom.prefix[index])) {
          copied = { ...atom, prefix, rest };
        }
      }

      if (copied !== atom) (replacements ??= new Map()).set(atom, copied);
    }

    if (replacements === undefined) return value;

    const mapped = replacements;
    const branches = value.branches.map((atom) => {
      const copied = mapped.get(atom);
      if (copied !== undefined) return copied;

      mapped.set(atom, atom);
      return atom;
    });
    return replaceBranches(value, branches, mapped, this.budget);
  }

  private readsCloseRoot(
    references: readonly FieldReference[] | undefined,
    rootScopes: ReadonlySet<symbol> | undefined,
    path: Path,
  ): boolean {
    if (references === undefined || rootScopes === undefined) return false;

    const reads = { root: false, local: false };
    const inspectArithmetic = (plan: readonly ArithmeticStep[]) => {
      for (const step of plan) {
        this.budget.consume(step.span);
        if (step.kind === "read") inspectPath(step.reference);

        if (step.kind === "call") {
          inspectScalarCall(step.call.arguments, step.span);
        }
      }
    };
    const inspectPath = (ref: PathReference) => {
      this.budget.consume(ref.span);
      if (ref.scope !== undefined && rootScopes.has(ref.scope)) reads.root = true;
      else reads.local = true;

      for (const step of ref.indexPath ?? []) {
        this.budget.consume(ref.span);
        if (typeof step !== "object") continue;

        if ("plan" in step) inspectArithmetic(step.plan);
        else inspectPath(step);
      }
    };
    const inspectScalarCall = (args: readonly ScalarCallArgument[], span: Span) => {
      visitScalarCallSources(args, () => {
        this.budget.consume(span);
      }, inspectPath, inspectArithmetic);
    };
    const inspectListTransform = ({ plan }: ListTransformReference) => {
      if (!("branches" in plan.source)) inspectPath(plan.source);

      for (const step of plan.steps) {
        this.budget.consume(step.span);
        inspectScalarCall(step.arguments, step.span);
      }
    };
    for (const ref of references) {
      this.budget.consume(ref.span);
      if (ref.operation === "arithmetic") {
        inspectArithmetic(ref.plan);
      } else if (ref.operation === "interpolation") {
        for (const part of ref.plan) {
          this.budget.consume(ref.span);
          if (arithmeticSource(part)) inspectArithmetic(part.steps);
          else if (isNestedScalarCall(part)) {
            inspectScalarCall(part.arguments, part.span);
          } else if (typeof part === "object") inspectPath(part);
        }
      } else if (ref.operation === "listValidator") {
        const { operand } = ref.plan;
        if (arithmeticSource(operand)) inspectArithmetic(operand.steps);
        else inspectPath(operand);
      } else if (ref.operation === "scalarCall" || ref.operation === "stringList") {
        inspectScalarCall(ref.plan.arguments, ref.span);
      } else if (ref.operation === "stringJoin") {
        const { input, separator } = ref.plan;
        inspectScalarCall([separator], ref.span);
        if (input.kind === "field") inspectPath(input.source);
        else if (input.kind === "list") inspectScalarCall(input.items, ref.span);
        else if (input.kind === "call") inspectScalarCall(input.plan.arguments, ref.span);
      } else if (ref.operation === "numericReduction") {
        if (ref.plan.input.operation === "listTransform") inspectListTransform(ref.plan.input);
        else inspectPath(ref.plan.input);
      } else if (ref.operation === "listTransform") {
        inspectListTransform(ref);
      } else if (ref.operation === "comprehension") {
        for (const step of ref.plan.steps) {
          for (const source of step.sources) inspectPath(source);
        }
      } else if (ref.operation === "scalarChoice") {
        for (const read of ref.reads) inspectPath(read);
      } else if (ref.operation === "listSlice") {
        inspectPath(ref.plan.source);
        for (const bound of [ref.plan.start, ref.plan.end]) {
          if (typeof bound === "object") {
            if ("plan" in bound) inspectArithmetic(bound.plan);
            else inspectPath(bound);
          }
        }
      } else if (ref.operation === "jsonMarshal") {
        inspectPath(ref.plan.operand);
      } else if (ref.operation === "jsonDecode") {
        inspectScalarCall([ref.plan.argument], ref.span);
      } else if (ref.operation === "predicate") {
        mapPredicateOperands(ref.plan, (operand) => {
          if (arithmeticSource(operand)) inspectArithmetic(operand.steps);
          else if (scalarSource(operand)) inspectPath(operand);
          else if (isNestedScalarCall(operand)) {
            inspectScalarCall(operand.arguments, operand.span);
          }

          return operand;
        }, (span, units) => {
          this.budget.consume(span, units);
        });
      } else {
        inspectPath(ref);
      }
    }

    if (reads.root && reads.local) {
      return reject("unsupported", "close() materialization cannot separate local and captured operands", path, [
        present(references[0]).span,
      ]);
    }

    return reads.root;
  }

  resolve(value: Choice, path: Path, parent?: StructFrame, depth = 0): Choice {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      return reject("limit", "CUE deferred reference nesting limit exceeded", path, value.sources);
    }

    if (!this.requireConcrete) value = this.activateGuards(value);

    if (
      this.requireConcrete &&
      value.branches.length > 0 &&
      !value.branches.some((branch) => viable(branch, this.budget, depth, this.viability))
    ) {
      return { branches: [], sources: value.sources };
    }

    const first = value.branches[0];
    if (!first) return value;

    if (value.branches.length === 1) {
      const branch = this.atom(first, path, parent, depth);
      return branch === first ? value : replaceBranches(value, [branch], new Map([[first, branch]]), this.budget);
    }

    return this.alternatives(value, path, parent, depth);
  }

  private activateGuards(value: Choice): Choice {
    const known = this.activatedGuards?.get(value);
    if (known !== undefined) return known;

    const activated = activateConditionalDefaults(value, this.budget);
    if (activated !== value) {
      (this.activatedGuards ??= new WeakMap()).set(value, activated);
    }

    return activated;
  }

  private alternatives(value: Choice, path: Path, parent: StructFrame | undefined, depth: number): Choice {
    const span = present(value.sources[0]);
    const untagged: UntaggedAlternatives | undefined = !this.identifiesAlternatives(value.branches, span)
      ? { path, branches: value.branches, current: present(value.branches[0]) }
      : undefined;
    if (untagged !== undefined) this.untagged.push(untagged);

    this.alternativeDepth++;
    const replacements = new Map<Atom, Atom>();
    const surviving: Atom[] = [];
    let incomplete: CueError | undefined;
    let changed = false;
    try {
      for (const atom of value.branches) {
        if (untagged !== undefined) untagged.current = atom;

        const pendingBefore = this.finalPendingCount;
        let branch: Atom;
        try {
          branch = this.atom(atom, path, parent, depth);
        } catch (error) {
          if (error instanceof IncompleteGuard) {
            incomplete ??= error;
            changed = true;
            continue;
          }

          // A direct incomplete computation can invalidate its arm. Nested
          // missing operands can instead remain visible in the selected struct.
          if (
            !this.requireConcrete &&
            (!this.finalValidation || this.untagged.length === 0) &&
            error instanceof CueError &&
            !(error instanceof IncompleteBound) &&
            error.diagnostic.code === "incomplete" &&
            error.diagnostic.path.length === path.length + 1 &&
            diagnosticPath(path).every((part, index) => error.diagnostic.path[index] === part)
          ) {
            incomplete ??= error;
            changed = true;
            continue;
          }

          if (this.requireConcrete || !(error instanceof IncompleteBound)) throw error;

          const { path: boundPath, sources } = error.diagnostic;
          if (error.receiver !== atom || boundPath.length !== path.length + 1) {
            return reject(
              "unsupported",
              "An incomplete bound in a nested value needs branch-local evaluation",
              boundPath,
              sources,
            );
          }

          incomplete ??= error;
          changed = true;
          continue;
        }

        if (branch !== atom && !viable(branch, this.budget, depth, this.viability)) {
          changed = true;
          continue;
        }

        if (depth === 0 && this.rootAlternativeInspection !== undefined) {
          this.rootAlternativeInspection.allSurvivorsPending &&= this.finalPendingCount !== pendingBefore;
        }

        changed ||= branch !== atom;
        replacements.set(atom, branch);
        surviving.push(branch);
      }
    } finally {
      this.alternativeDepth--;
      if (untagged !== undefined) this.untagged.pop();
    }

    if (!changed) return value;

    // A disjunct with an incomplete deferred operand is an error candidate.
    // Keep its diagnostic in case every arm fails.
    if (surviving.length === 0 && incomplete !== undefined) throw incomplete;

    const resolved = replaceBranches(value, surviving, replacements, this.budget);
    if (this.requireConcrete || surviving.length <= 1 || value.disjunctiveConjuncts?.marked !== true) return resolved;

    if (this.finalValidation || resolved.conjunctDefaultGroups === undefined) {
      return reject(
        "unsupported",
        "Recomputing defaults across disjunctive CUE conjuncts needs branch-local evaluation",
        path,
        value.sources,
      );
    }

    // When every original mark in a conjunct is eliminated, all surviving
    // products are neutral with respect to that conjunct's preference.
    const active = resolved.conjunctDefaultGroups.filter((group) => group.size > 0);
    this.budget.consume(span, surviving.length * active.length);
    const defaults = active.length === 0
      ? []
      : surviving.filter((branch) => active.every((group) => group.has(branch)));

    return { ...resolved, defaults };
  }

  private atom(atom: Atom, path: Path, parent: StructFrame | undefined, depth: number): Atom {
    switch (atom.kind) {
      case "recursive":
      case "scalar":
        return atom;
      case "struct":
        if (this.requireFields && !this.inspectingDefinition && this.alternativeDepth === 0 && atom.conditionalGuards === undefined) {
          for (const [name, field] of atom.fields) {
            this.budget.consume(present(field.value.sources[0]));
            if (field.presence === "required") {
              return reject("required", "Required field has no value", [...path, name], field.value.sources);
            }
          }
        }

        if (!this.requireConcrete && atom.conditionalGuards !== undefined) {
          const [name, { domain, regular }] = present(atom.conditionalGuards.entries().next().value);
          throw new IncompleteGuard({
            code: regular ? "incomplete" : "required",
            message: regular ? "CUE conditional guard has no concrete value" : "Required field has no value",
            path: diagnosticPath([...path, name]),
            sources: domain.sources,
          });
        }

        return this.materialize(this.frame(atom, path, parent), depth);
      case "list": {
        if (atom.matches !== undefined) {
          const guarded = (value: Choice) => hasConditionalGuard(value, this.budget, depth + 1);
          if (
            (!this.requireConcrete && atom.prefix.some(guarded)) ||
            atom.matches.some((match) => guarded(match.item))
          ) {
            return reject(
              "unsupported",
              "list.MatchN needs the authored CUE conditional guard domain",
              path,
              atom.sources,
            );
          }
        }

        const prefix = atom.prefix.map((item, index) => this.resolve(item, [...path, index], parent, depth + 1));
        const rest =
          this.requireConcrete && atom.rest
            ? this.resolve(atom.rest, [...path, openListItem], parent, depth + 1)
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
      const requiredConstraint =
        this.alternativeDepth > 0 &&
        field.presence === "required" &&
        field.references?.some((reference) =>
          isBoundReference(reference) ||
          ((!this.finalValidation || this.untagged.length === 0) && isComputationReference(reference)),
        ) === true;
      if (
        this.requireConcrete ||
        field.presence === "regular" ||
        requiredConstraint ||
        ((this.inspectingDefinition || this.inspectNamedConstraints) && field.presence === "required")
      ) {
        result = this.field(frame, name, field);
        try {
          const value = this.resolve(result.value, [...path, name], frame, depth + 1);
          if (value !== result.value) result = { ...result, value };
        } catch (error) {
          if (
            this.finalValidation && error instanceof CueError && error.diagnostic.code === "cycle" &&
            field.references?.some((reference) => reference.operation === "comprehension") === true
          ) {
            return reject("unsupported", "CUE JSON Final cannot resolve a cyclic generated field", [...path, name], error.diagnostic.sources);
          }

          throw error;
        }
      }

      fields.set(name, result);
      changed ||= result !== field;
    }

    const pattern =
      this.requireConcrete && atom.pattern
        ? this.resolve(atom.pattern, [...path, patternField], frame, depth + 1)
        : atom.pattern;
    const labelRules = this.requireConcrete
      ? atom.labelRules?.map((rule) => {
          const value = this.resolve(rule.value, [...path, patternField], frame, depth + 1);

          return value === rule.value ? rule : { ...rule, value };
        })
      : atom.labelRules;
    changed ||= labelRules?.some((rule, index) => rule !== atom.labelRules?.[index]) ?? false;

    const failure = this.requireConcrete ? undefined : this.capturedConflict(frame, depth);
    if (failure !== undefined) {
      const definition = present(atom.definitions?.get(failure));
      const definitions = new Map(atom.definitions);
      definitions.set(failure, { branches: [], sources: definition.sources });
      return (frame.materialized = { ...atom, fields, pattern, ...(labelRules ? { labelRules } : {}), definitions });
    }

    frame.materialized =
      changed || pattern !== atom.pattern ? { ...atom, fields, pattern, ...(labelRules ? { labelRules } : {}) } : atom;
    return frame.materialized;
  }

  private capturedConflict(frame: StructFrame, depth: number): string | undefined {
    if (!frame.atom.definitions) return undefined;

    const previous = this.inspectingDefinition;
    this.inspectingDefinition = true;
    try {
      for (const [name, value] of frame.atom.definitions) {
        this.budget.consume(present(value.sources[0]));
        if (frame.atom.hiddenConstraints?.has(name) === true || !capturedNestedDefinitions.has(value)) continue;

        const resolved = this.resolve(value, [...frame.path, memberName(name)], frame, depth + 1);
        if (!resolved.branches.some((branch) => viable(branch, this.budget, depth + 1))) return name;
      }
    } finally {
      this.inspectingDefinition = previous;
    }

    return undefined;
  }

  private suppliedFrame(
    schema: Struct,
    data: unknown,
    path: Path,
    parent: StructFrame | undefined,
    reader: DataReader,
  ): StructFrame {
    const value = meet(choice(schema), reader.read(data, path), this.budget, path.length);
    const receiver = value.branches[0];
    if (receiver?.kind !== "struct") {
      return reject("conflict", "Incompatible CUE lexical receiver", path, value.sources);
    }

    return this.frame(receiver, path, parent);
  }

  private suppliedAncestors(
    parent: CaptureFrame | undefined,
    path: Path,
    createReader: () => DataReader,
  ): StructFrame | undefined {
    const ancestors: CaptureFrame[] = [];
    for (let cursor = parent; cursor; cursor = cursor.parent) {
      this.budget.consume(present(cursor.atom.sources[0]));
      ancestors.push(cursor);
    }

    let frame: StructFrame | undefined;
    for (const source of ancestors.reverse()) {
      const at = path.slice(0, source.level);
      frame = this.suppliedFrame(source.atom, source.input, at, frame, createReader());
    }

    return frame;
  }

  validateCaptures(atom: Struct, input: unknown, parent: CaptureFrame | undefined, path: Path): Diagnostic | undefined {
    const frame = this.suppliedAncestors(parent, path, () => new DataReader(this.budget));
    const receiver = this.suppliedFrame(atom, input, path, frame, new DataReader(this.budget));
    const invalid = this.capturedConflict(receiver, path.length);

    return invalid === undefined
      ? undefined
      : {
          code: "conflict",
          message: "Incompatible CUE definition",
          path: [...path, memberName(invalid)],
          sources: present(atom.definitions?.get(invalid)).sources,
        };
  }

  // Resolve the selected field itself before traversing children. A source struct
  // can contain an unrelated descendant that reads another field in that struct.
  private field(frame: StructFrame, name: string, field: FieldValue): FieldValue {
    const references = field.references;
    if (references === undefined) return field;

    const reference = references[0];
    if (reference === undefined) return field;

    const bounds = references.some(isBoundReference);
    const computations = references.some(isComputationReference);
    const path = [...frame.path, name];
    const sources = field.value.sources;
    const liveValue = computations || (!bounds && references.some((item) => item.operation !== undefined || item.hidden === undefined));
    if (
      liveValue &&
      this.finalValidation &&
      this.untagged.some((alternative) => this.rootAlternativeInspection === undefined || alternative.path.length > 0)
    ) {
      return reject("unsupported", "CUE JSON final validation needs a resolved deferred alternative", path, sources);
    }

    const cached = frame.fields.get(name);
    if (cached) return cached;

    if (references.some((item) => item.operation === undefined && item.scalarCycle === true)) {
      if (this.requireConcrete) this.checkAlternativeCoverage(path, reference.span, false);

      this.scalarAliasCycle(frame, name, path, reference.span);
      return present(frame.fields.get(name));
    }

    if (frame.active.has(name)) {
      return reject("cycle", "Cyclic CUE field reference", path, sources);
    }

    if (++this.activeFields + path.length > limits.depth) {
      return reject("limit", "CUE field reference depth limit exceeded", path, sources);
    }

    frame.active.add(name);
    try {
      const span = reference.span;
      const steps = fieldReferenceSteps(reference);
      this.budget.consume(span, references.length * steps);
      let result: FieldValue;
      if (isComputationReference(reference) || computations) {
        result = this.computation(frame, field, references, path);
      } else if (bounds) {
        result = this.bounds(frame, field, references, path);
      } else {
        result = this.alias(frame, field, reference, path);
      }

      if (this.requireConcrete && this.untagged.length > 0 && liveValue) {
        const composite = references.some((item) => item.operation === "jsonDecode") ||
          result.value.branches.some((atom) => atom.kind !== "scalar");
        this.checkAlternativeCoverage(path, reference.span, composite);
      }

      frame.fields.set(name, result);
      return result;
    } catch (error) {
      if (
        this.finalValidation &&
        (error instanceof UnresolvedFinalSource ||
          (reference.operation === "length" && error instanceof CueError && error.diagnostic.code === "incomplete"))
      ) {
        const pending = this.finalPending(field, field.value);
        frame.fields.set(name, pending);
        return pending;
      }

      if (this.inspectingDefinition && error instanceof CueError && error.diagnostic.code === "incomplete") {
        if (field.value.branches.length === 0) {
          return reject("unsupported", "An incomplete operand prevents checking the nested CUE field conflict", path, sources);
        }

        return field;
      }

      if (this.alternativeDepth > 0 && field.value.foldMayDefer && error instanceof IncompleteBound) {
        return reject(
          "unsupported",
          "A disjunctive field with an unresolved bound needs branch-local default evaluation",
          path,
          error.diagnostic.sources,
        );
      }

      throw error;
    } finally {
      frame.active.delete(name);
      this.activeFields--;
    }
  }

  private scalarAliasCycle(frame: StructFrame, first: string, path: Path, span: Span): void {
    const members = new Map<string, AliasReference>();
    let name = first;
    let shared: Choice | undefined;
    let marked = 0;
    let unresolvedDefaults = false;
    while (!members.has(name)) {
      this.budget.consume(span);
      if (members.size >= limits.depth) {
        return reject("limit", "CUE scalar alias cycle exceeds the reference limit", path, [span]);
      }

      const field = frame.atom.fields.get(name);
      const references = field?.references ?? [];
      this.budget.consume(span, references.length);
      const edge = references.find(
        (item): item is AliasReference => item.operation === undefined && item.scalarCycle === true,
      );
      if (
        field?.presence !== "regular" ||
        edge === undefined ||
        references.some((item) => !sameFieldReference(item, edge))
      ) {
        return reject("unsupported", "A CUE scalar alias cycle needs regular fields and a single local source", path, [
          span,
        ]);
      }

      const value = field.value;
      this.budget.consume(span, value.branches.length);
      if (value.branches.some((atom) => atom.kind !== "scalar" || atom.labelTerms !== undefined)) {
        return reject("unsupported", "A CUE scalar alias cycle needs scalar constraints", path, value.sources);
      }

      if (value.defaults !== undefined || value.conjoinedDefaults !== undefined) {
        marked++;
      }

      unresolvedDefaults ||=
        value.unresolvedDefaults === true ||
        value.groupedDefaultMarks === true ||
        value.patternDefaults === "ambiguous";
      shared = shared === undefined ? value : meet(shared, value, this.budget, path.length);
      members.set(name, edge);
      name = edge.name;
    }

    if (name !== first || shared === undefined) {
      return reject("unsupported", "A CUE scalar alias cycle needs a closed chain in the same struct", path, [span]);
    }

    if (
      !this.requireConcrete &&
      shared.branches.length > 1 &&
      (marked > 1 || unresolvedDefaults || shared.unresolvedDefaults === true)
    ) {
      return reject(
        "unsupported",
        "Competing defaults in a CUE scalar alias cycle need branch-local evaluation",
        path,
        [span],
      );
    }

    // Completion shares the meet. Compiled validation checks equality with a
    // representative field when the common value is not already a single literal.
    const atom = shared.branches[0];
    const live =
      this.requireConcrete &&
      atom !== undefined &&
      (shared.branches.length !== 1 || atom.kind !== "scalar" || atom.literal === undefined);
    for (const [member, edge] of members) {
      this.budget.consume(edge.span);
      frame.fields.set(member, {
        presence: "regular",
        value: shared,
        ...(live && member !== first ? { references: [{ name: first, span: edge.span }] } : {}),
      });
    }
  }

  private finalPending(field: FieldValue, value: Choice): FieldValue {
    const pending = { presence: field.presence, value };
    (this.pendingFinalFields ??= new WeakSet()).add(pending);
    this.finalPendingCount++;

    return pending;
  }

  private joinFinalComprehensions(references: readonly FieldReference[]): readonly FieldReference[] {
    const first = references[0];
    if (references.length < 2 || first?.operation !== "comprehension" || first.closed === true) return references;

    const steps: ComprehensionReference["plan"]["steps"][number][] = [];
    for (const reference of references) {
      if (reference.operation !== "comprehension" || reference.closed === true || reference.plan.shape !== first.plan.shape) {
        return references;
      }

      this.budget.consume(reference.span, reference.plan.steps.length);
      for (const step of reference.plan.steps) steps.push(step);
    }

    return [{ ...first, plan: { shape: first.plan.shape, steps } }];
  }

  private computation(
    frame: StructFrame,
    field: FieldValue,
    references: readonly FieldReference[],
    path: Path,
  ): FieldValue {
    if (this.finalValidation) references = this.joinFinalComprehensions(references);

    if (
      references.filter((reference) => reference.operation === "jsonDecode").length > 1 &&
      this.copyUsesRecursiveClosure(frame, present(field.value.sources[0]))
    ) {
      return reject("unsupported", "Multiple live CUE JSON decoders need shared recursive closure", path, field.value.sources);
    }

    const choices = references.filter((reference) => reference.operation === "scalarChoice");
    if (choices.length > 0) {
      if (choices.length !== references.length) {
        return reject("unsupported", "A layered CUE field choice needs branch-local evaluation with other live constraints",
          path, field.value.sources);
      }

      try {
        return this.layeredFieldChoice(frame, field, choices, path);
      } catch (error) {
        if (error instanceof CueError && error.diagnostic.path.length === 0) {
          return reject(error.diagnostic.code, error.diagnostic.message, path, error.diagnostic.sources);
        }

        throw error;
      }
    }

    let value = field.value;
    let waiting = false;
    const live: FieldReference[] = [];
    const closedComprehension = references.find(
      (reference) => reference.operation === "comprehension" && reference.closed === true,
    );
    if (closedComprehension !== undefined && this.hasClosedComprehensionDestination(value, closedComprehension.span)) {
      return reject(
        "unsupported",
        "A deferred CUE comprehension combined with a closed destination needs shared closure",
        path,
        [closedComprehension.span],
      );
    }

    const hasListValidator = references.some((reference) => reference.operation === "listValidator");
    const hasValidator = hasListValidator || references.some(
      (reference) => reference.operation === "scalarCall" && reference.plan.validator !== undefined,
    );
    const combinesWithBounds = hasValidator || references.some(
      (reference) => reference.operation === "arithmetic" && reference.bound !== undefined,
    );
    // Final keeps built-in tests provisional until every required operand
    // expression resolves, while preserving subject kinds and explicit shape.
    const refinements: ((subject: Choice) => Choice)[] = [];
    let unsettled = false;
    const meetConstraint = (constraint: Choice) => {
      value = meet(value, constraint, this.budget, path.length);
    };
    if (this.finalValidation && (hasListValidator || references.some(
      (reference) =>
        reference.operation === "stringList" || reference.operation === "stringJoin" ||
        reference.operation === "numericReduction" || reference.operation === "listTransform",
    ))) {
      const fixed = value.branches.find(hasListTests);
      if (fixed?.kind === "list") {
        if (value.branches.length !== 1) {
          return reject("unsupported", "Mixed fixed and live CUE list validators need a resolved list alternative", path, value.sources);
        }

        const { lengthBounds, uniqueItems, sortedStrings, contains, matches, ...shape } = fixed;
        const open = listLengthConstraint(fixed.sources);
        const provisional = lengthBounds?.withoutShape === true
          ? { ...shape, lengthBounds: open.lengthBounds }
          : shape;
        value = replaceBranches(value, [provisional], new Map([[fixed, provisional]]), this.budget);
        const constraint = choice({
          ...open,
          ...(lengthBounds === undefined ? {} : { lengthBounds: { ...lengthBounds, withoutShape: true } }),
          ...(uniqueItems === undefined ? {} : { uniqueItems }),
          ...(sortedStrings === undefined ? {} : { sortedStrings }),
          ...(contains === undefined ? {} : { contains }),
          ...(matches === undefined ? {} : { matches }),
        });
        refinements.push((subject) => meet(subject, constraint, this.budget, path.length));
      }
    }

    const provisional = this.finalValidation && hasValidator && (references.length > 1 || refinements.length > 0);
    const refinement = (shape: Choice, apply: (subject: Choice) => Choice) => {
      if (provisional) {
        meetConstraint(shape);
        refinements.push(apply);
      } else {
        value = apply(value);
      }
    };
    for (const reference of references) {
      if (reference.operation === "scalarChoice") continue;

      const { span } = reference;
      if (!isComputationReference(reference)) {
        if (combinesWithBounds && isBoundReference(reference)) {
          const resolved = this.bounds(frame, { ...field, value }, [reference], path);
          value = resolved.value;
          if (resolved.references !== undefined) live.push(...resolved.references);

          const incomplete = this.pendingFinalFields?.has(resolved) === true;
          waiting ||= incomplete;
          unsettled ||= incomplete;

          continue;
        }

        return reject(
          "unsupported",
          "Combining deferred computations with other live CUE field constraints is unsupported",
          path,
          [span],
        );
      }

      try {
        if (reference.operation !== "arithmetic") {
          const result = reference.operation === "comprehension"
            ? this.comprehension(frame, reference, path, value)
            : this.fieldComputation(frame, reference, path);
          const { constraint, pending } = result;
          if (this.finalValidation && pending?.operation === "jsonDecode" && pending.closed === true &&
            this.needsPendingCompositeClosure(value, span)) {
            return reject("unsupported", "CUE JSON final validation needs nested closure for a pending decoder", path, [span]);
          }

          if (this.finalValidation && pending?.operation === "listTransform" &&
            this.copyUsesRecursiveClosure(frame, span) && this.needsPendingCompositeClosure(value, span)) {
            return reject("unsupported", "CUE JSON Final needs closure for a pending list transformation", path, [span]);
          }

          if (
            this.finalValidation && pending?.operation === "comprehension" && pending.closed === true &&
            this.needsPendingCompositeClosure(value, span)
          ) {
            return reject("unsupported", "CUE JSON Final needs closure for a pending comprehension destination", path, [span]);
          }

          const atom = constraint.branches[0];
          const validator = reference.operation === "listValidator" ||
            (reference.operation === "scalarCall" && reference.plan.validator !== undefined);
          if (validator && (atom?.kind === "scalar" || atom?.kind === "list")) {
            if ("abstractOnly" in result) {
              meetConstraint(constraint);
              const abstract = value.branches.filter((branch) => {
                if (branch.kind === "list") return branch.lengthBounds?.withoutShape === true;

                return branch.kind === "scalar" && !("literal" in branch);
              });
              value = replaceBranches(value, abstract, new Map(abstract.map((branch) => [branch, branch])), this.budget);
            } else {
              const sources = [span];
              const shape = atom.kind === "list"
                ? listLengthConstraint(sources)
                : { kind: "scalar" as const, type: atom.type, sources };
              refinement(choice(shape), (subject) => meet(subject, constraint, this.budget, path.length));
            }
          } else {
            meetConstraint(constraint);
          }

          unsettled ||= "unsettled" in result;
          if (pending) {
            if (this.finalValidation) {
              waiting = true;
              unsettled ||= !validator;
            } else {
              live.push(pending);
            }
          }

          continue;
        }

        const operator = reference.bound;
        const computedBound = operator !== undefined;
        const regex = operator !== undefined && matchOperator(operator);
        const result = this.finalValidation
          ? runFinalArithmetic(
              reference.plan,
              (source) => this.finalArithmeticInput(frame, source, path, false, computedBound && reference.plan.length === 1),
              this.budget,
              (call) => this.finalArithmeticCall(frame, call, path),
            )
          : runArithmetic(
              reference.plan,
              (source) => this.arithmeticInput(frame, source, path, computedBound),
              this.budget,
              (call) => this.arithmeticCall(frame, call, path),
            );
        if (result === incompleteArithmetic) {
          waiting = true;
          unsettled = true;
          continue;
        }

        if (result === undefined) {
          value = { branches: [], sources: [span] };
        } else if (typeof result === "object" && "input" in result) {
          const pending = regex && result.input !== "string"
            ? { branches: [], sources: [span] }
            : choice({ kind: "scalar", type: result.input, sources: [span] });
          value = meet(value, pending, this.budget, path.length);
          live.push(reference);
        } else if (regex) {
          value = this.regexComputation(value, operator, result, span, path.length);
        } else {
          const constraint = operator === undefined
            ? arithmeticResult(result, span)
            : bound(operator, typeof result === "string" || result instanceof CueBytes ? result : authoredNumber(result), span);
          meetConstraint(choice(constraint));
        }
      } catch (error) {
        if (
          reference.operation === "arithmetic" &&
          reference.bound !== undefined &&
          error instanceof CueError &&
          error.diagnostic.code === "incomplete"
        ) {
          throw new IncompleteBound(frame.atom, error.diagnostic.message, path, span);
        }

        if (error instanceof RegexCompileError) {
          throw new RegexCompileError({ ...error.diagnostic, path: diagnosticPath(path) });
        }

        if (error instanceof CueError && error.diagnostic.path.length === 0) {
          return reject(error.diagnostic.code, error.diagnostic.message, path, error.diagnostic.sources);
        }

        throw error;
      }
    }

    if (!unsettled) {
      try {
        for (const apply of refinements) value = apply(value);
      } catch (error) {
        if (error instanceof CueError && error.diagnostic.path.length === 0) {
          return reject(error.diagnostic.code, error.diagnostic.message, path, error.diagnostic.sources);
        }

        throw error;
      }
    }

    if (waiting && value.branches.length > 0) return this.finalPending(field, value);

    return {
      presence: field.presence,
      value,
      ...(live.length > 0 && value.branches.length > 0 ? { references: live } : {}),
    };
  }

  private layeredFieldChoice(
    frame: StructFrame,
    field: FieldValue,
    choices: readonly ScalarChoiceReference[],
    path: Path,
  ): FieldValue {
    if (field.value.disjunctiveConjuncts?.marked === true && field.value.branches.length > 1) {
      return reject("unsupported", "A layered CUE field choice needs the authored order of grouped defaults",
        path, field.value.sources);
    }

    let result: Choice | undefined;
    const live: ScalarChoiceReference[] = [];
    const filter = this.hardScalarChoice(field.value) ? field.value : undefined;
    for (const reference of choices) {
      this.budget.consume(reference.span);
      const resolved = this.scalarChoice(frame, reference.plan, path, 0, filter);
      if (resolved === undefined) {
        live.push(reference);
      } else {
        result = result === undefined ? resolved : this.meetLayeredChoices(result, resolved, path);
      }
    }

    let value = result ?? field.value;
    if (result !== undefined && filter === undefined) value = this.meetLayeredChoices(result, field.value, path);

    return { presence: field.presence, value, ...(live.length > 0 ? { references: live } : {}) };
  }

  private hardScalarChoice(value: Choice): boolean {
    return value.branches.length === 1 && value.branches[0]?.kind === "scalar" &&
      value.defaults === undefined && value.conjoinedDefaults === undefined && value.groupedDefaultMarks !== true;
  }

  private meetLayeredChoices(left: Choice, right: Choice, path: Path): Choice {
    const result = meet(left, right, this.budget, path.length);
    if (result.branches.length <= 1 || (left.nestedDefaults !== true && right.nestedDefaults !== true)) return result;

    // Folded arms cannot preserve the preference order of two independent choice groups.
    return { ...result, nestedDefaults: true, unresolvedDefaults: true };
  }

  private scalarChoice(
    frame: StructFrame,
    plan: ScalarChoicePlan,
    path: Path,
    depth: number,
    filter?: Choice,
  ): Choice | undefined {
    const { span } = plan;
    this.budget.consume(span);
    if (depth + path.length > limits.depth) {
      return reject("limit", "CUE field choice nesting limit exceeded", path, [span]);
    }

    const sources = [span];
    const narrow = (value: Choice): Choice => {
      if (filter === undefined) return value;

      const result = meet(value, filter, this.budget, path.length);
      if (value.nestedDefaults !== true || result.branches.length <= 1) return result;

      return {
        ...result,
        nestedDefaults: true,
        ...(result.branches.length < value.branches.length ? { unresolvedDefaults: true } : {}),
      };
    };

    switch (plan.kind) {
      case "value":
        return narrow(plan.value);
      case "definition": {
        const source = this.source(frame, plan.source, path, "fieldChoice");
        if (this.requireConcrete && (source.mayBeAbsent || source.projected)) return undefined;

        if (source.mayBeAbsent) return reject("incomplete", "A layered CUE field choice needs a supplied definition receiver", path, [span]);

        return narrow(source.value);
      }
      case "arithmetic": {
        if (this.requireConcrete) {
          for (const step of plan.steps) {
            this.budget.consume(step.span);
            if (step.kind !== "read") continue;

            const source = this.source(frame, step.reference, path, "alias");
            if (source.mayBeAbsent || source.projected) return undefined;
          }
        }

        const result = this.finalValidation
          ? runFinalArithmetic(plan.steps, (source) => this.finalArithmeticInput(frame, source, path), this.budget)
          : runArithmetic(plan.steps, (source) => this.arithmeticInput(frame, source, path), this.budget);
        if (result === incompleteArithmetic) {
          return reject("incomplete", "A layered CUE field choice needs a concrete arithmetic operand", path, sources);
        }

        if (typeof result === "object" && "input" in result) return undefined;

        return result === undefined ? { branches: [], sources } : narrow(choice(arithmeticResult(result, span)));
      }
      case "or": {
        const arms = [];
        let provenance: readonly Span[] = sources;
        let projected = false;
        for (const operand of plan.operands) {
          const { plan: arm, marked } = operand;
          let value: Choice | undefined;
          try {
            value = this.scalarChoice(frame, arm, path, depth + 1, filter);
          } catch (error) {
            if (!(error instanceof CueError) || !["incomplete", "type", "conflict"].includes(error.diagnostic.code)) throw error;

            if (this.finalValidation && !this.inspectNamedConstraints && error.diagnostic.code === "incomplete") {
              return reject("unsupported", "CUE JSON Final needs resolved operands for a layered field choice",
                path, error.diagnostic.sources);
            }

            // This arm cannot produce a value in the unified receiver.
            value = { branches: [], sources: error.diagnostic.sources };
          }

          if (value === undefined) {
            projected = true;
          } else {
            provenance = joinSources(provenance, value.sources);
            arms.push({ value, marked, span: arm.span });
          }
        }

        return projected
          ? undefined
          : combineAlternatives(arms, plan.operands.some(({ marked }) => marked), provenance, this.budget);
      }
      case "and": {
        // Hard bounds can eliminate inner arms before their defaults reach an enclosing choice.
        let hard = filter;
        const operands: ScalarChoicePlan[] = [];
        for (const operand of plan.operands) {
          this.budget.consume(operand.span);
          if (operand.kind === "value" && this.hardScalarChoice(operand.value)) {
            hard = hard === undefined ? operand.value : meet(hard, operand.value, this.budget, path.length);
          } else {
            operands.push(operand);
          }
        }

        let result: Choice | undefined;
        let projected = false;
        for (const operand of operands) {
          const resolved = this.scalarChoice(frame, operand, path, depth + 1, hard);
          if (resolved === undefined) projected = true;
          else result = result === undefined ? resolved : this.meetLayeredChoices(result, resolved, path);
        }

        return projected ? undefined : (result ?? hard);
      }
    }
  }

  private fieldComputation(
    frame: StructFrame,
    reference: Exclude<ComputationReference, { operation: "arithmetic" | "scalarChoice" | "comprehension" }>,
    path: Path,
  ) {
    switch (reference.operation) {
      case "predicate":
        return this.predicate(frame, reference, path);
      case "interpolation":
        return this.interpolation(frame, reference, path);
      case "scalarCall":
        return this.scalarCall(frame, reference, path);
      case "listValidator":
        return this.listValidator(frame, reference, path);
      case "jsonDecode":
        return this.jsonDecode(frame, reference, path);
      case "jsonMarshal":
        return this.jsonMarshal(frame, reference, path);
      case "listSlice":
        return this.listSlice(frame, reference, path);
      case "stringList":
        return this.stringList(frame, reference, path);
      case "stringJoin":
        return this.stringJoin(frame, reference, path);
      case "numericReduction":
        return this.numericReduction(frame, reference, path);
      case "listTransform":
        return this.listTransform(frame, reference, path);
    }
  }

  private hasClosedComprehensionDestination(value: Choice, span: Span, depth = 0): boolean {
    this.budget.consume(span, 1 + value.branches.length);
    if (depth > limits.depth) fail("limit", "CUE comprehension destination exceeds the nesting limit", span);

    const nested = (part: Choice) => this.hasClosedComprehensionDestination(part, span, depth + 1);

    return value.branches.some((atom) => {
      if (atom.kind === "list") {
        return atom.prefix.some(nested) || (atom.rest !== undefined && nested(atom.rest));
      }

      return atom.kind === "recursive" || (atom.kind === "struct" && (atom.closed || atom.recursivelyClosed === true));
    });
  }

  resolveSuppliedProjection(
    reference: ComprehensionReference | AliasReference | ScalarChoiceReference,
    context: CaptureFrame,
    reader: DataReader,
    subject?: Choice,
  ): Choice {
    const path = Array.from({ length: context.level }, () => patternField);
    const frame = present(this.suppliedAncestors(context, path, () => reader));

    const destination = [...path, patternField];

    if (reference.operation === "comprehension") return this.comprehension(frame, reference, destination, subject).constraint;

    if (reference.operation === "scalarChoice") return present(this.scalarChoice(frame, reference.plan, destination, 0));

    return this.source(frame, reference, destination, "alias").value;
  }

  private comprehensionInput(
    frame: StructFrame,
    operand: AliasReference,
    reference: ComprehensionReference,
    path: Path,
  ): Choice | undefined {
    this.budget.consume(operand.span);
    const source = this.source(frame, operand, path);
    if (this.finalValidation && source.mayBeAbsent) return undefined;

    const resolved = this.resolve(source.value, source.path, source.parent, source.path.length);
    if (this.finalValidation && resolved.branches.length === 0) return resolved;

    const { span, plan } = reference;
    const atom = builtinOperand(resolved, this.budget, span);
    if (this.finalValidation && atom?.kind === "scalar") {
      return atom.type === "any" && atom.literal === undefined ? undefined : { branches: [], sources: [span] };
    }

    if (source.mayBeAbsent || atom === undefined || (atom.kind === "scalar" && atom.literal === undefined)) {
      return reject("incomplete", "A deferred CUE comprehension needs an unambiguous iteration source", path, [span]);
    }

    if (atom.kind !== plan.shape) {
      return reject("unsupported", "A deferred CUE comprehension requires a list for list output or a struct for map output", path, [span]);
    }

    return choice(atom);
  }

  private comprehension(
    frame: StructFrame,
    reference: ComprehensionReference,
    path: Path,
    subject?: Choice,
  ): { constraint: Choice; pending?: ComprehensionReference } {
    const { span, plan } = reference;
    const sources = [span];
    const top = () => choice({ kind: "scalar", type: "any", sources });
    const shape = () => {
      if (plan.shape === "list") return choice({ kind: "list", prefix: [], rest: top(), sources });

      if (this.finalValidation || this.requireConcrete) return top();

      return choice({ kind: "struct", fields: new Map(), pattern: undefined, closed: false, sources });
    };
    const authored = reference.destination;
    const pending = () => ({
      constraint: authored?.branches[0]?.kind === plan.shape ? authored : shape(),
      pending: reference,
    });

    if (this.requireConcrete) {
      for (const step of plan.steps) {
        for (const source of step.sources) this.source(frame, source, path, "alias");
      }

      return pending();
    }

    let constraint = authored;
    let waiting = false;
    let resolvedSteps = 0;
    for (const [index, step] of plan.steps.entries()) {
      const inputs: Choice[] = [];
      for (const operand of step.sources) {
        try {
          const source = this.comprehensionInput(frame, operand, reference, path);
          if (source === undefined) continue;

          if (source.branches.length === 0) return { constraint: source };

          inputs.push(source);
        } catch (error) {
          if (this.finalValidation && error instanceof CueError) {
            if (error.diagnostic.code === "incomplete") continue;

            if (error.diagnostic.code === "cycle") {
              return reject("unsupported", "CUE JSON Final cannot resolve a cyclic comprehension", path, sources);
            }
          }

          throw error;
        }
      }

      if (inputs.length !== step.sources.length) {
        waiting = true;
        if (step.hasAuthoredDestination === true || inputs.length > 0) {
          return reject("unsupported", "CUE JSON Final needs all sources for shared comprehension closure", path, sources);
        }

        continue;
      }

      let closure: "open" | "deferred" | "apply" = "open";
      if (reference.closed === true) closure = !waiting && index + 1 === plan.steps.length ? "apply" : "deferred";

      try {
        constraint = step.expand(inputs, closure, constraint, this.budget);
        resolvedSteps++;
      } catch (error) {
        if (this.finalValidation && error instanceof CueError && error.diagnostic.code === "incomplete") {
          waiting = true;
          continue;
        }

        throw error;
      }
    }

    if (waiting && resolvedSteps === 0) return pending();

    const result = present(constraint);
    if (waiting && !this.finalComprehensionHasScalarItems(result)) {
      return reject("unsupported", "CUE JSON Final needs shared closure for a partially resolved comprehension", path, sources);
    }

    // A map with only optional fields contributes no members to a non-struct
    // value. Its closed receiver can still rule out new list elements.
    const empty = result.branches[0];
    const supplied = subject?.branches[0];
    if (
      authored?.branches[0]?.kind !== "struct" && result.branches.length === 1 &&
      empty?.kind === "struct" &&
      subject?.branches.length === 1 && supplied !== undefined &&
      supplied.kind !== "struct" && (supplied.kind !== "scalar" || supplied.type !== "any")
    ) {
      this.budget.consume(span, empty.fields.size);
      if ([...empty.fields.values()].every((field) => field.presence === "optional")) {
        if (empty.closed && supplied.kind === "list" && supplied.prefix.length > 0) {
          return { constraint: { branches: [], sources: result.sources } };
        }

        return { constraint: top() };
      }
    }

    if (!this.finalValidation) return { constraint: result };

    const tagged = new Map<Atom, Atom>();
    for (const atom of result.branches) {
      this.budget.consume(span);
      if (atom.kind === "list") tagged.set(atom, { ...atom, generatedList: true });
      else if (atom.kind === "struct") tagged.set(atom, { ...atom, generatedStruct: true });
      else tagged.set(atom, atom);
    }

    return {
      constraint: replaceBranches(result, [...tagged.values()], tagged, this.budget),
      ...(waiting && this.inspectNamedConstraints ? { pending: reference } : {}),
    };
  }

  private finalComprehensionHasScalarItems(value: Choice): boolean {
    const span = present(value.sources[0]);
    this.budget.consume(span, 1 + value.branches.length);

    return value.branches.every((atom) => {
      if (atom.kind !== "list" || atom.rest !== undefined) return false;

      return atom.prefix.every((item) => {
        this.budget.consume(span, 1 + item.branches.length);

        return item.branches.every((branch) => branch.kind === "scalar");
      });
    });
  }

  private listTransform(
    frame: StructFrame,
    reference: ListTransformReference,
    path: Path,
  ): { constraint: Choice; pending?: ListTransformReference } {
    const { span, plan } = reference;
    const sources = [span];
    const bottom = { constraint: { branches: [], sources } };
    const incomplete = () => {
      if (this.finalValidation) {
        return { constraint: choice({ kind: "scalar", type: "any", sources }), pending: reference };
      }

      return reject("incomplete", "A live CUE list transform needs a list and integer arguments", path, sources);
    };

    try {
      const source: Source = "branches" in plan.source
        ? { value: plan.source, path, parent: frame, mayBeAbsent: false }
        : this.source(frame, plan.source, path, "listTransform");
      const readers = this.scalarArgumentReaders(frame, path);
      const readArguments = (step: ListTransformStep) => {
        this.budget.consume(step.span);

        return step.arguments.map((argument) =>
          resolveScalarArgument(argument, "int", this.budget, readers, this.finalValidation),
        );
      };

      // A failed argument expression remains an error even if an earlier
      // transform cannot yet produce its list.
      const finalArguments = this.finalValidation ? plan.steps.map(readArguments) : undefined;
      if (finalArguments?.some((args) => args.includes(undefined)) === true) return bottom;

      let result = source.value;
      for (const [index, step] of plan.steps.entries()) {
        const args = finalArguments?.[index] ?? readArguments(step);
        if (this.requireConcrete) {
          const stepSources = [step.span];
          const rest = step.name === "SortStrings"
            ? choice({ kind: "scalar", type: "string", sources: stepSources })
            : this.listTransformItemType(step, result) ?? choice({ kind: "scalar", type: "any", sources: stepSources });
          result = choice({ kind: "list", prefix: [], rest, sources: stepSources });
          continue;
        }

        if (result.branches.length === 0 || args.includes(undefined)) return bottom;

        if ((index === 0 && (source.pendingIndex || source.pendingFinal)) || args.includes(unresolvedCallArgument)) {
          return incomplete();
        }

        if (args.includes(invalidCallArgument)) return bottom;

        if (step.name === "FlattenN" && !args.every((argument) => typeof argument === "number")) return incomplete();

        if (index === 0) {
          if (source.mayBeAbsent) return incomplete();

          result = this.resolve(result, source.path, source.parent, source.path.length);
          if (result.branches.length === 0) return bottom;
        }

        const list = builtinOperand(result, this.budget, step.span);
        if (list === undefined || (list.kind === "scalar" && list.type === "any")) return incomplete();

        if (this.finalValidation && step.name === "FlattenN" && list.kind === "scalar" && list.literal === undefined) {
          return incomplete();
        }

        if (list.kind !== "list") return bottom;

        if (!args.every((argument) => typeof argument === "number")) return incomplete();

        const output = transformLiveList(step.name, list, args[0], args[1], step.span, this.budget, this.finalValidation);
        if (output === pendingCallArgument) return incomplete();

        if (output === undefined) return bottom;

        checkListTransformOutput(output, step.span, this.budget);
        result = output;
      }

      return this.requireConcrete ? { constraint: result, pending: reference } : { constraint: result };
    } catch (error) {
      if (error instanceof CueError && error.diagnostic.code === "cycle") {
        return reject("unsupported", "A cyclic CUE list transform needs a supplied-value fixpoint", path, sources);
      }

      if (this.finalValidation && error instanceof CueError && error.diagnostic.code === "incomplete") return incomplete();

      throw error;
    }
  }

  private listTransformItemType({ name, span }: ListTransformStep, value: Choice): Choice | undefined {
    if (name === "FlattenN") return undefined;

    const items = new Set<Atom>();
    const project = (choice: Choice, listDepth: number): boolean => {
      for (const atom of choice.branches) {
        this.budget.consume(span);
        if (listDepth === 0) {
          items.add(atom);
          if (items.size > limits.alternatives) return false;
        } else {
          if (atom.kind !== "list") return false;

          const itemDepth = listDepth - 1;
          if (atom.prefix.some((item) => !project(item, itemDepth)) ||
            (atom.rest !== undefined && !project(atom.rest, itemDepth))) {
            return false;
          }
        }
      }

      return true;
    };
    if (!project(value, name === "Concat" ? 2 : 1) || items.size === 0) return undefined;

    return { branches: [...items], sources: [span] };
  }

  private numericReduction(
    frame: StructFrame,
    reference: NumericReductionReference,
    path: Path,
  ): { constraint: Choice; pending?: NumericReductionReference } {
    const { span, plan } = reference;
    const sources = [span];
    const pending = (type: "number" | "any") => ({ constraint: choice({ kind: "scalar", type, sources }), pending: reference });
    const incomplete = () => {
      if (this.finalValidation) return pending("any");

      return reject("incomplete", "A live CUE list reducer needs numeric elements", path, sources);
    };

    const bottom = { constraint: { branches: [], sources } };
    let value: Choice;
    if (plan.input.operation === "listTransform") {
      const transformed = this.listTransform(frame, plan.input, path);
      if (this.requireConcrete) return pending("number");

      if (transformed.pending !== undefined) return incomplete();

      value = transformed.constraint;
    } else {
      let source: Source;
      try {
        source = this.source(frame, plan.input, path, "reduction");
      } catch (error) {
        if (error instanceof CueError && error.diagnostic.code === "cycle") {
          return reject("unsupported", "A cyclic CUE list reduction needs a supplied-value fixpoint", path, sources);
        }

        if (this.finalValidation && error instanceof CueError && error.diagnostic.code === "incomplete") return incomplete();

        throw error;
      }

      if (this.requireConcrete) return pending("number");

      if (source.value.branches.length === 0) return bottom;

      if (source.mayBeAbsent || source.pendingIndex || source.pendingFinal) return incomplete();

      value = this.resolve(source.value, source.path, source.parent, source.path.length);
    }

    if (value.branches.length === 0) return bottom;

    const atom = builtinOperand(value, this.budget, span, true);
    if (atom === undefined || (atom.kind === "scalar" && atom.type === "any")) return incomplete();

    const result = reduceLiveNumericList(plan.name, atom, span, this.budget, this.finalValidation);
    if (result === pendingCallArgument) return incomplete();

    return result === undefined ? bottom : { constraint: result };
  }

  private stringJoin(
    frame: StructFrame,
    reference: StringJoinReference,
    path: Path,
  ): { constraint: Choice; pending?: StringJoinReference } {
    const { span, plan } = reference;
    const sources = [span];
    const { input: operand } = plan;
    const readers = this.scalarArgumentReaders(frame, path);
    const resolve = (argument: ScalarCallArgument) =>
      resolveScalarArgument(argument, "string", this.budget, readers, this.finalValidation);
    const readSeparator = () => this.joinDependency(path, span, () => resolve(plan.separator));
    if (this.requireConcrete) {
      // Visit dependencies before retaining a plan that reads supplied data.
      readSeparator();
      if (operand.kind === "list") {
        operand.items.forEach(resolve);
      } else {
        this.joinDependency(path, span, () => {
          if (operand.kind === "field") this.source(frame, operand.source, path, "alias");
          else if (operand.kind === "call") operand.plan.arguments.forEach(resolve);
        });
      }

      return { constraint: choice({ kind: "scalar", type: "string", sources }), pending: reference };
    }

    const bottom = { constraint: { branches: [], sources } };
    const pending = () => {
      if (!this.finalValidation) {
        return reject("incomplete", "CUE strings.Join needs a concrete list of strings and a separator", path, sources);
      }

      return { constraint: choice({ kind: "scalar", type: "any", sources }), pending: reference };
    };

    const separator = readSeparator();
    const input = operand.kind === "list"
      ? undefined
      : this.joinDependency(path, span, () => this.stringJoinArgument(frame, operand, span, path));
    if (separator === undefined || (operand.kind !== "list" && input === undefined)) return bottom;

    if (input === unresolvedCallArgument || separator === unresolvedCallArgument) return pending();

    if (separator === invalidCallArgument) return bottom;

    if (typeof input === "object" && input.kind !== "list") {
      if (input.kind === "scalar" && input.type === "any") return pending();

      return bottom;
    }

    if (typeof separator !== "string" || input === pendingCallArgument) return pending();

    // Join inspects list elements only after the separator resolves. A failed
    // element expression then takes precedence over incomplete conversions.
    const items = operand.kind === "list" ? operand.items.map(resolve) : undefined;
    if (items?.includes(undefined) === true) return bottom;

    const result = items !== undefined
      ? joinStringValues(items.length, separator, span, this.budget, (index) => {
          const item = items[index];
          if (typeof item === "string") return item;

          return item === invalidCallArgument ? undefined : pendingCallArgument;
        })
      : joinCueList(input, separator, span, this.budget, this.finalValidation);
    if (result === pendingCallArgument) return pending();

    return result === undefined
      ? bottom
      : { constraint: choice({ kind: "scalar", type: "string", literal: result, sources }) };
  }

  private joinDependency<T>(path: Path, span: Span, read: () => T): T {
    try {
      return read();
    } catch (error) {
      if (error instanceof CueError && error.diagnostic.code === "cycle") {
        return reject("unsupported", "CUE strings.Join needs a supplied-value fixpoint for this recursive argument", path, [span]);
      }

      throw error;
    }
  }

  private stringJoinArgument(
    frame: StructFrame,
    operand: Exclude<StringJoinInput, { kind: "list" }>,
    span: Span,
    path: Path,
  ): Atom | typeof unresolvedCallArgument | typeof pendingCallArgument | undefined {
    let value: Choice;
    try {
      if (operand.kind === "call") {
        const result = this.stringList(frame, { operation: "stringList", plan: operand.plan, span }, path);
        if (result.pending) return unresolvedCallArgument;

        value = result.constraint;
      } else if (operand.kind === "field") {
        const source = this.source(frame, operand.source, path, "alias");
        if (source.pendingFinal || source.pendingIndex) return unresolvedCallArgument;

        if (source.mayBeAbsent) return pendingCallArgument;

        value = this.resolve(source.value, source.path, source.parent, source.path.length);
      } else {
        value = operand.value;
      }
    } catch (error) {
      if (this.finalValidation && error instanceof CueError && error.diagnostic.code === "incomplete") {
        return unresolvedCallArgument;
      }

      throw error;
    }

    if (value.branches.length === 0) return undefined;

    return builtinOperand(value, this.budget, span) ?? pendingCallArgument;
  }

  private stringList(
    frame: StructFrame,
    reference: StringListReference,
    path: Path,
  ): { constraint: Choice; pending?: StringListReference } {
    const { span, plan } = reference;
    const sources = [span];
    const readers = this.scalarArgumentReaders(frame, path);
    const args = plan.arguments.map((argument) =>
      resolveScalarArgument(argument, "string", this.budget, readers, this.finalValidation),
    );
    const unknown = choice({ kind: "scalar", type: "any", sources });
    if (args.includes(undefined)) return { constraint: { branches: [], sources } };

    if (this.finalValidation && args.includes(unresolvedCallArgument)) return { constraint: unknown, pending: reference };

    if (args.includes(invalidCallArgument)) return { constraint: { branches: [], sources } };

    if (typeof args[0] === "string" && (plan.name === "Runes" || typeof args[1] === "string")) {
      const separator = typeof args[1] === "string" ? args[1] : "";
      return { constraint: stringListValue(plan.name, args[0], separator, sources, this.budget) };
    }

    if (this.finalValidation) return { constraint: unknown, pending: reference };

    if (this.requireConcrete) {
      const rest = choice({ kind: "scalar", type: stringListItemType(plan.name), sources });

      return {
        constraint: choice({ kind: "list", prefix: [], rest, sources }),
        pending: reference,
      };
    }

    return reject("incomplete", "CUE string list generation needs concrete strings", path, sources);
  }

  private listSlice(
    frame: StructFrame,
    reference: ListSliceReference,
    path: Path,
  ): { constraint: Choice; pending?: ListSliceReference } {
    const { span, plan } = reference;
    const sources = [span];
    const unknown = choice({ kind: "scalar", type: "any", sources });
    const impossible = { branches: [], sources };
    // Keep definition inspection independent of data that can extend an open source.
    if (this.inspectingDefinition) return { constraint: unknown, pending: reference };

    let located: Source;
    try {
      located = this.source(frame, plan.source, path, "predicate");
    } catch (error) {
      if (this.finalValidation && error instanceof CueError && error.diagnostic.code === "incomplete") {
        return { constraint: unknown, pending: reference };
      }

      throw error;
    }

    const needsListClosure = !plan.explicitList && this.copyUsesRecursiveClosure(frame, span);
    if (this.requireConcrete) {
      const items = new Set<Atom>();
      for (const atom of located.value.branches) {
        this.budget.consume(span);
        if (atom.kind === "list") {
          for (const item of atom.prefix) this.collectSliceItems(items, item, span);

          if (atom.rest !== undefined) this.collectSliceItems(items, atom.rest, span);
        } else if (atom.kind === "scalar" && atom.type === "any") {
          this.collectSliceItems(items, unknown, span);
        }
      }

      return {
        constraint: choice({
          kind: "list",
          prefix: [],
          rest: items.size > 0 ? { branches: [...items], sources } : unknown,
          sources,
        }),
        pending: needsListClosure ? { ...reference, needsListClosure: true } : reference,
      };
    }

    if (needsListClosure) {
      return reject("unsupported", "A live CUE slice in a definition needs an explicit destination list", path, sources);
    }

    if (located.mayBeAbsent) {
      if (this.finalValidation) return { constraint: unknown, pending: reference };

      return reject("incomplete", "CUE list slicing needs a supplied list", path, sources);
    }

    const alternatives = presentOperandBranches(located.value, (units) => {
      this.budget.consume(span, units);
    });
    const source = alternatives[0];
    if (source === undefined) return { constraint: impossible };

    if (alternatives.length > 1) {
      return reject("unsupported", "A live CUE slice needs an unambiguous source list", path, located.value.sources);
    }

    if (source.kind === "scalar" && source.type === "any" && this.finalValidation) return { constraint: impossible };

    if (source.kind === "scalar" && (source.type === "bytes" || source.type === "any")) {
      return reject("unsupported", "Live CUE slicing needs a list source with known shape", path, source.sources);
    }

    if (source.kind !== "list" || source.lengthBounds?.withoutShape === true) return { constraint: impossible };

    const start = this.liveSliceBound(frame, plan.start, path);
    if (start === undefined || (start !== pendingIndexKey && (start < 0 || start > source.prefix.length))) {
      return { constraint: impossible };
    }

    // CUE checks the low endpoint before it resolves the high endpoint.
    let end: number | typeof pendingIndexKey | undefined = pendingIndexKey;
    if (start !== pendingIndexKey) {
      end = plan.end === undefined ? source.prefix.length : this.liveSliceBound(frame, plan.end, path);
    }

    if (start === pendingIndexKey || end === pendingIndexKey) {
      if (this.finalValidation) {
        // Final compares a known low endpoint with zero when an explicit high endpoint is pending.
        return start !== pendingIndexKey && start > 0
          ? { constraint: impossible }
          : { constraint: unknown, pending: reference };
      }

      return reject("incomplete", "CUE list slicing needs concrete endpoints", path, sources);
    }

    if (end === undefined || start > end || end > source.prefix.length) return { constraint: impossible };

    this.budget.consume(span, end - start);
    const prefix = source.prefix.slice(start, end);
    for (const item of prefix) {
      const copy = { copiesStruct: false, unsupportedShape: false, unresolvedStructural: false };
      this.checkAliasValue(item, path, path.length + 1, span, copy);
      if (copy.copiesStruct) {
        return reject("unsupported", "Live CUE slices of struct elements need copied list closure", path, item.sources);
      }
    }

    return { constraint: choice({ kind: "list", prefix, rest: undefined, sources: joinSources(sources, source.sources) }) };
  }

  private liveSliceBound(
    frame: StructFrame,
    index: number | IndexKey,
    path: Path,
  ): number | typeof pendingIndexKey | undefined {
    if (typeof index === "number") return index;

    const { span } = index;
    try {
      if ("plan" in index) {
        const result = runArithmetic(index.plan, (operand) => this.arithmeticInput(frame, operand, path), this.budget);
        if (typeof result === "object" && "float" in result && result.float) {
          return reject("unsupported", "Floating-point CUE slice bounds are unsupported", path, [span]);
        }

        return integerArithmeticCount(result, span);
      }

      const source = this.source(frame, index, path, "predicate");
      const candidates = presentOperandBranches(source.value, (units) => {
        this.budget.consume(span, units);
      });
      const first = candidates[0];
      if (first === undefined) return undefined;

      if (source.mayBeAbsent || (candidates.length > 1 && candidates.some((atom) =>
        !sameAlternative(first, atom, this.budget, span, "constraints"),
      ))) {
        return pendingIndexKey;
      }

      if (first.kind === "scalar" && first.type === "float" && first.literal !== undefined) {
        return reject("unsupported", "Floating-point CUE slice bounds are unsupported", path, first.sources);
      }

      const selected = classifyCallArgument("exactInt", first);
      if (selected === invalidCallArgument) return undefined;

      if (typeof selected !== "number" && typeof selected !== "bigint") return pendingIndexKey;

      // A BigInt endpoint is outside every bounded list, but it remains an
      // integer while the other endpoint is pending.
      if (typeof selected === "bigint") return selected < 0n ? -Infinity : Infinity;

      return selected;
    } catch (error) {
      if (this.finalValidation && error instanceof CueError && error.diagnostic.code === "incomplete") {
        return pendingIndexKey;
      }

      throw error;
    }
  }

  private collectSliceItems(items: Set<Atom>, item: Choice, span: Span): void {
    this.budget.consume(span, item.branches.length);
    for (const atom of item.branches) {
      items.add(atom);
      if (items.size > limits.alternatives) fail("limit", "Too many item alternatives in a live CUE list slice", span);
    }
  }

  private jsonMarshal(
    frame: StructFrame,
    reference: JsonMarshalReference,
    path: Path,
  ): { constraint: Choice; pending?: JsonMarshalReference } {
    const { span, plan: { operand, stream } } = reference;
    const sources = [span];
    const pending = (): { constraint: Choice; pending: JsonMarshalReference } => ({
      constraint: choice({ kind: "scalar", type: "any", sources }),
      pending: reference,
    });
    const source = this.source(frame, operand, path, "marshal");
    if (source.value.branches.length === 0 && source.pendingIndex !== true) {
      return { constraint: { branches: [], sources } };
    }

    if (this.requireConcrete) {
      return {
        constraint: choice({ kind: "scalar", type: "string", sources }),
        pending: !source.computedMarshalSource && this.canMarshalCompiledInput(source.value, span)
          ? reference
          : { ...reference, needsSourceRepresentation: true },
      };
    }

    if (source.mayBeAbsent || source.pendingFinal) {
      if (this.finalValidation) return pending();

      return reject("incomplete", "CUE JSON marshaling needs a supplied source", path, sources);
    }

    try {
      const value = this.resolve(source.value, source.path, source.parent, source.path.length);
      const literal = marshalJsonText(value, stream, this.budget, span);
      return { constraint: choice({ kind: "scalar", type: "string", literal, sources }) };
    } catch (error) {
      if (!(error instanceof CueError)) throw error;

      const { code, message } = error.diagnostic;
      const provenance = joinSources(sources, error.diagnostic.sources);
      if (this.finalValidation && (code === "incomplete" || code === "required")) {
        return pending();
      }

      if (code === "type" || code === "conflict") return { constraint: { branches: [], sources: provenance } };

      return reject(code, message, path, provenance);
    }
  }

  private canMarshalCompiledInput(value: Choice, span: Span): boolean {
    return value.branches.every((atom) => {
      this.budget.consume(span);
      if (atom.kind === "scalar") {
        return atom.numberText === undefined ||
          (atom.type === "int" && typeof atom.literal === "number" && atom.numberText === String(atom.literal));
      }

      return atom.kind === "list" &&
        atom.prefix.every((item) => this.canMarshalCompiledInput(item, span)) &&
        (atom.rest === undefined || this.canMarshalCompiledInput(atom.rest, span));
    });
  }

  private needsPendingCompositeClosure(value: Choice, span: Span, depth = 0): boolean {
    this.budget.consume(span);
    if (depth > limits.depth) fail("limit", "CUE JSON decoding nesting limit exceeded", span);

    return value.branches.some((atom) => {
      this.budget.consume(span);
      if (atom.kind === "struct") {
        if (depth > 0) return true;

        for (const field of atom.fields.values()) {
          if (this.needsPendingCompositeClosure(field.value, span, depth + 1)) return true;
        }
      } else if (atom.kind === "list") {
        if (depth > 0 && atom.prefix.length > 0) return true;

        return atom.prefix.some((item) => this.needsPendingCompositeClosure(item, span, depth + 1)) ||
          (atom.rest !== undefined && this.needsPendingCompositeClosure(atom.rest, span, depth + 1));
      }

      return atom.kind === "recursive";
    });
  }

  private jsonDecode(
    frame: StructFrame,
    reference: JsonDecodeReference,
    path: Path,
  ): { constraint: Choice; pending?: JsonDecodeReference } {
    const { span, plan: { argument, stream, independentShape } } = reference;
    const sources = [span];
    const closed = independentShape !== true && this.copyUsesRecursiveClosure(frame, span);
    const input = resolveScalarArgument(argument, "jsonText", this.budget, this.scalarArgumentReaders(frame, path), this.finalValidation);
    if (typeof input === "string") {
      return {
        constraint: decodeJson(input, stream, span, this.budget, (document) =>
          jsonDocumentValue(document, this.budget, path.length, { closed })),
      };
    }

    if (input === undefined || input === invalidCallArgument || typeof input === "number" || typeof input === "bigint") {
      return { constraint: { branches: [], sources } };
    }

    if (!this.requireConcrete && !this.finalValidation) {
      return reject("incomplete", "CUE JSON decoding needs a concrete string or UTF-8 bytes", path, sources);
    }

    return {
      constraint: choice({ kind: "scalar", type: "any", sources }),
      pending: { ...reference, ...(closed ? { closed: true } : {}) },
    };
  }

  private listValidator(
    frame: StructFrame,
    reference: ListValidatorReference,
    path: Path,
  ): { constraint: Choice; pending?: ListValidatorReference; abstractOnly?: true; unsettled?: true } {
    const { span, plan: { operand, operator } } = reference;
    if (operator === "Contains") return this.listMembership(frame, reference, path);

    const sources = [span];
    const list = () => choice(listLengthConstraint(sources));
    let count: CallArgument;
    try {
      if (arithmeticSource(operand)) {
        const result = this.finalValidation
          ? runFinalArithmetic(operand.steps, (source) => this.finalArithmeticInput(frame, source, path), this.budget)
          : runArithmetic(operand.steps, (source) => this.arithmeticInput(frame, source, path), this.budget);
        if (result === incompleteArithmetic) {
          count = unresolvedCallArgument;
        } else if (typeof result === "object" && "input" in result) {
          if (result.input === "number") return { constraint: list(), pending: reference };

          count = invalidCallArgument;
        } else {
          count = result === undefined ? undefined : integerArithmeticCount(result, span) ?? invalidCallArgument;
        }
      } else {
        count = this.callArgument(frame, operand, path, "int");
      }
    } catch (error) {
      if (!this.finalValidation || !(error instanceof CueError) || error.diagnostic.code !== "incomplete") throw error;

      count = unresolvedCallArgument;
    }

    if (typeof count === "number") return { constraint: choice(listLengthConstraint(sources, operator, count)) };

    if (typeof count === "object") return { constraint: list(), pending: reference };

    if (this.finalValidation) {
      if (count === pendingCallArgument) return { constraint: list(), pending: reference };

      if (count === unresolvedCallArgument) {
        return { constraint: choice({ kind: "scalar", type: "any", sources }), pending: reference, unsettled: true };
      }

      if (count === invalidCallArgument) return { constraint: list(), abstractOnly: true };
    } else if (count === pendingCallArgument || count === unresolvedCallArgument) {
      return reject("incomplete", "A CUE list length validator needs a concrete count", path, sources);
    }

    return { constraint: { branches: [], sources } };
  }

  private scalarCall(
    frame: StructFrame,
    reference: ScalarCallReference,
    path: Path,
  ): { constraint: Choice; pending?: ScalarCallReference; abstractOnly?: true; unsettled?: true } {
    const { span, plan } = reference;
    if (plan.fixed !== undefined) return { constraint: plan.fixed };

    const { validator } = plan;
    const offset = validator === undefined ? 0 : 1;
    const pendingType = validator === undefined ? "any" : "string";
    const sources = [span];
    const bottom: Choice = { branches: [], sources };
    const args = resolveScalarArguments(plan.arguments, plan.call, offset, span, this.budget,
      this.scalarArgumentReaders(frame, path), this.finalValidation,
    );
    if (args.includes(undefined)) return { constraint: bottom };

    // CUE waits for unresolved expressions before checking parameter kinds.
    // A plain typed value still exposes its kind while it is incomplete.
    if (this.finalValidation && args.includes(unresolvedCallArgument)) {
      return { constraint: choice({ kind: "scalar", type: "any", sources }), pending: reference, unsettled: true };
    }

    if (args.includes(invalidCallArgument)) {
      if (validator === undefined || !this.finalValidation) return { constraint: bottom };

      // A partial call produces a string constraint before its argument is
      // checked against a concrete subject.
      return { constraint: choice({ kind: "scalar", type: "string", sources }), abstractOnly: true };
    }

    if (args.some((arg) => typeof arg === "symbol")) {
      if (this.requireConcrete) {
        return reject("unsupported", "A compiled CUE scalar call needs a concrete or live argument", path, sources);
      }

      if (!this.finalValidation) {
        return reject("incomplete", "A CUE scalar call needs a concrete argument", path, sources);
      }

      return { constraint: choice({ kind: "scalar", type: pendingType, sources }), pending: reference };
    }

    if (!concreteScalarArguments(args)) {
      const type = validator === undefined && !this.finalValidation ? plan.call.result : pendingType;
      const constraint = choice({ kind: "scalar", type, sources });

      return { constraint, pending: { ...reference, plan: { ...plan, arguments: args } } };
    }

    if (validator !== undefined) {
      const test = createStringTest(validator, args[0]);

      return {
        constraint: test === undefined ? bottom : choice({ kind: "scalar", type: "string", sources, stringTests: [test] }),
      };
    }

    const value = plan.call.run(args, span, this.budget);

    return {
      constraint: value === undefined ? bottom : choice({ kind: "scalar", type: plan.call.result, literal: value, sources }),
    };
  }

  private finalArithmeticCall(frame: StructFrame, call: NestedScalarCall, path: Path): FinalArithmeticInput | undefined {
    const value = resolveScalarInvocation(call, this.budget, this.scalarArgumentReaders(frame, path), true);
    if (typeof value === "symbol" || isNestedScalarCall(value)) return incompleteArithmetic;

    return scalarArithmeticOperand(value);
  }

  private arithmeticCall(frame: StructFrame, call: NestedScalarCall, path: Path): ArithmeticInput | undefined {
    const value = resolveScalarInvocation(call, this.budget, this.scalarArgumentReaders(frame, path), false);
    if (isNestedScalarCall(value)) {
      if (call.call.result === "bool") return undefined;

      return { input: call.call.result === "int" ? "number" : "string" };
    }

    if (typeof value === "symbol") {
      return reject("incomplete", "CUE arithmetic needs a concrete scalar call result", path, [call.span]);
    }

    return scalarArithmeticOperand(value);
  }

  private scalarArgumentReaders(frame: StructFrame, path: Path): ScalarArgumentReaders {
    return {
      read: (source, kind) => this.scalarCallArgument(frame, source, path, kind),
      arithmetic: (expression, kind) => this.scalarArithmeticArgument(frame, expression, kind, path),
    };
  }

  private scalarArithmeticArgument(
    frame: StructFrame,
    expression: ArithmeticExpression,
    kind: CallArgumentKind,
    path: Path,
  ): ScalarCallArgument {
    const { steps, span } = expression;
    const result = this.finalValidation
      ? runFinalArithmetic(
          steps, (source) => this.finalArithmeticInput(frame, source, path), this.budget,
          (call) => this.finalArithmeticCall(frame, call, path),
        )
      : runArithmetic(
          steps, (source) => this.arithmeticInput(frame, source, path), this.budget,
          (call) => this.arithmeticCall(frame, call, path),
        );
    if (result === incompleteArithmetic) return unresolvedCallArgument;

    if (typeof result === "object" && "input" in result) return expression;

    return arithmeticCallArgument(result, kind, span);
  }

  private scalarCallArgument(frame: StructFrame, source: OperandReference, path: Path, kind: CallArgumentKind): CallArgument {
    try {
      return this.callArgument(frame, source, path, kind);
    } catch (error) {
      if (this.finalValidation && error instanceof CueError && error.diagnostic.code === "incomplete") {
        return unresolvedCallArgument;
      }

      throw error;
    }
  }

  private callArgument(
    frame: StructFrame,
    operand: OperandReference,
    path: Path,
    kind: CallArgumentKind,
  ): CallArgument {
    if (operand.operation === "length") {
      const value = this.lengthOperand(frame, operand, path, this.finalValidation);
      if (value === "live" && this.finalValidation) return unresolvedCallArgument;

      if (value === undefined) return undefined;

      if (kind === "string" || kind === "jsonText") return invalidCallArgument;

      return value === "live" ? operand : value;
    }

    const source = this.source(frame, operand, path, this.finalValidation ? "bound" : "predicate");
    if (source.value.branches.length === 0) return undefined;

    if (source.mayBeAbsent) return this.requireConcrete ? operand : unresolvedCallArgument;

    const candidates = this.requireConcrete
      ? source.value.branches
      : presentOperandBranches(source.value, (units) => {
          this.budget.consume(operand.span, units);
        });
    const first = candidates[0];
    if (first === undefined) return undefined;

    if (candidates.length > 1 && !candidates.every((atom) =>
      sameAlternative(first, atom, this.budget, operand.span, "constraints"),
    )) {
      return this.requireConcrete ? operand : unresolvedCallArgument;
    }

    const value = classifyCallArgument(kind, first);
    return value === pendingCallArgument && this.requireConcrete ? operand : value;
  }

  private membershipOperand(
    frame: StructFrame,
    operand: OperandReference | ArithmeticExpression,
    path: Path,
  ): Atom | typeof unresolvedCallArgument | undefined {
    if (arithmeticSource(operand)) {
      const result = this.finalValidation
        ? runFinalArithmetic(operand.steps, (source) => this.finalArithmeticInput(frame, source, path), this.budget)
        : runArithmetic(operand.steps, (source) => this.arithmeticInput(frame, source, path), this.budget);
      if (result === undefined) return undefined;

      if (result === incompleteArithmetic || (typeof result === "object" && "input" in result)) {
        return unresolvedCallArgument;
      }

      return arithmeticResult(result, operand.span);
    }

    if (operand.operation === "length") {
      const value = this.lengthOperand(frame, operand, path, this.finalValidation);
      if (value === "live") return unresolvedCallArgument;

      return value === undefined ? undefined : { kind: "scalar", type: "int", literal: value, sources: [operand.span] };
    }

    const source = this.source(frame, operand, path, this.finalValidation ? "membership" : "predicate");
    if (source.value.branches.length === 0) return undefined;

    if (source.pendingIndex === true || (source.mayBeAbsent && !this.finalValidation)) return unresolvedCallArgument;

    const selected = builtinOperand(source.value, this.budget, operand.span);
    if (selected?.kind !== "struct" && selected?.kind !== "list") return selected ?? unresolvedCallArgument;

    const materialized = this.resolve(source.value, source.path, source.parent, source.path.length);
    if (materialized.branches.length === 0) return undefined;

    return builtinOperand(materialized, this.budget, operand.span) ?? unresolvedCallArgument;
  }

  private listMembership(
    frame: StructFrame,
    reference: ListValidatorReference,
    path: Path,
  ): { constraint: Choice; pending?: ListValidatorReference; unsettled?: true } {
    const { span, plan: { operand } } = reference;
    const sources = [span];
    if (this.requireConcrete) {
      return { constraint: choice(listLengthConstraint(sources)), pending: reference };
    }

    try {
      const atom = this.membershipOperand(frame, operand, path);
      if (atom === undefined) return { constraint: { branches: [], sources } };

      if (atom !== unresolvedCallArgument) {
        const list = listMembershipConstraint(atom, span, (units) => {
          this.budget.consume(span, units);
          return true;
        });
        const needle = list.contains[0];
        if (needle.concrete || needle.invalid === true) return { constraint: choice(list) };

        if (this.finalValidation) return { constraint: choice(list), pending: reference };
      }
    } catch (error) {
      if (!this.finalValidation || !(error instanceof CueError) || error.diagnostic.code !== "incomplete") throw error;
    }

    if (this.finalValidation) {
      return { constraint: choice({ kind: "scalar", type: "any", sources }), pending: reference, unsettled: true };
    }

    return reject("incomplete", "A CUE list membership validator needs a concrete member", path, sources);
  }

  private regexComputation(value: Choice, op: RegexOperator, pattern: ArithmeticValue, span: Span, depth: number): Choice {
    if (!this.finalValidation) {
      return typeof pattern === "string"
        ? meet(choice(regexBound(op, pattern, span, this.budget)), value, this.budget, depth)
        : { branches: [], sources: [span] };
    }

    // CUE Final unifies the bound's kind even when there is no concrete
    // subject on which to run the regex operator.
    let type: Kind = "number";
    if (typeof pattern === "string") type = "string";
    else if (pattern instanceof CueBytes) type = "bytes";

    const typed = meet(value, choice({ kind: "scalar", type, sources: [span] }), this.budget, depth);
    const abstract = typed.branches.filter((branch) => branch.kind === "scalar" && !("literal" in branch));
    if (abstract.length === typed.branches.length) return typed;

    if (typeof pattern !== "string") {
      return replaceBranches(typed, abstract, new Map(abstract.map((branch) => [branch, branch])), this.budget);
    }

    return meet(choice(regexBound(op, pattern, span, this.budget)), typed, this.budget, depth);
  }

  private interpolation(
    frame: StructFrame,
    reference: InterpolationReference,
    path: Path,
  ): { constraint: Choice; pending?: InterpolationReference } {
    const { span } = reference;
    const plan = reference.plan.map((part): InterpolationPart => {
      this.budget.consume(span);
      if (typeof part !== "object") return part;

      try {
        if (arithmeticSource(part)) return this.interpolationArithmetic(frame, part, path);

        if (isNestedScalarCall(part)) return this.interpolationCall(frame, part, path);

        return this.interpolationOperand(frame, part, path);
      } catch (error) {
        if (this.finalValidation && error instanceof CueError && error.diagnostic.code === "incomplete") return part;

        throw error;
      }
    });
    const sources = [span];
    if (plan.includes(undefined)) return { constraint: { branches: [], sources } };

    const pending = plan.findIndex((part) => typeof part === "object");
    const invalid = plan.indexOf(invalidInterpolationValue);
    // Final can defer conversion after the first incomplete part. Failed
    // operand expressions still make the interpolation invalid in any order.
    if (invalid >= 0 && (!this.finalValidation || pending < 0 || invalid < pending)) {
      return { constraint: { branches: [], sources } };
    }

    if (pending >= 0) {
      const type = this.finalValidation ? "any" : "string";
      return { constraint: choice({ kind: "scalar", type, sources }), pending: { ...reference, plan } };
    }

    const literal = renderInterpolation(
      plan,
      (part) => (typeof part === "string" ? part : undefined),
      span,
      this.budget,
    );

    if (reference.authored?.used === true && reference.authored.text !== literal) {
      return reject(
        "unsupported",
        "Changing a CUE interpolation already read by an authored expression needs reevaluation",
        path,
        sources,
      );
    }

    return {
      constraint:
        literal === undefined
          ? { branches: [], sources }
          : choice({ kind: "scalar", type: "string", literal, sources }),
    };
  }

  private interpolationArithmetic(frame: StructFrame, part: ArithmeticExpression, path: Path): InterpolationPart {
    const result = this.finalValidation
      ? runFinalArithmetic(
          part.steps, (source) => this.finalArithmeticInput(frame, source, path, true), this.budget,
          (call) => this.finalArithmeticCall(frame, call, path),
        )
      : runArithmetic(
          part.steps, (source) => this.arithmeticInput(frame, source, path, false, true), this.budget,
          (call) => this.arithmeticCall(frame, call, path),
        );
    if (result === incompleteArithmetic || (typeof result === "object" && "input" in result)) return part;

    return interpolateArithmetic(result, part.span);
  }

  private interpolationCall(frame: StructFrame, part: NestedScalarCall, path: Path): InterpolationPart {
    const result = resolveScalarInvocation(part, this.budget, this.scalarArgumentReaders(frame, path), this.finalValidation);
    if (isNestedScalarCall(result)) return part;

    if (typeof result === "symbol") {
      return this.finalValidation ? part : reject("incomplete", "CUE interpolation needs a concrete scalar call result", path, [part.span]);
    }

    return interpolationScalar(result, part.span);
  }

  private interpolationOperand(frame: StructFrame, part: OperandReference, path: Path): InterpolationPart {
    const { span } = part;
    if (part.operation === "length") {
      const length = this.lengthOperand(frame, part, path);
      return length === "live" ? part : interpolationScalar(length, span);
    }

    const source = this.source(frame, part, path, "interpolation");
    const indexed = part.selectors?.some((key) => typeof key === "number") === true;
    const definition = part.definitionSteps !== undefined;
    const candidates = this.requireConcrete
      ? source.value.branches
      : presentOperandBranches(source.value, (units) => {
          this.budget.consume(span, units);
        });
    if (
      this.requireConcrete &&
      part.indexPath !== undefined &&
      source.mayBeAbsent &&
      candidates.some((atom) => atom.kind !== "scalar" || (atom.type !== "string" && atom.type !== "bool" && atom.type !== "null"))
    ) {
      return reject("unsupported", "A compiled CUE lookup in interpolation needs stable scalar spelling", path, [span]);
    }

    let fixed: string | typeof invalidInterpolationValue | undefined;
    for (const candidate of candidates) {
      this.budget.consume(span);
      if (candidate.kind !== "scalar" || candidate.labelTerms !== undefined) {
        return reject("unsupported", "A deferred CUE interpolation requires scalar operands", path, [span]);
      }

      const { literal } = candidate;
      if (literal === undefined) continue;

      if (candidate.derivedNumberSpelling === true || (!definition && indexed && candidate.numberText !== undefined)) {
        return reject(
          "unsupported",
          "Deferred CUE interpolation cannot track numeric spelling through an eager expression",
          path,
          [span],
        );
      }

      const text = literalInterpolation(candidate, span, candidate.sources.includes(inputSpan));
      if (this.requireConcrete && !definition && typeof literal === "number" && text !== interpolationScalar(literal, span)) {
        return reject("unsupported", "A compiled CUE interpolation needs stable numeric spelling", path, [span]);
      }

      this.budget.consume(span, Math.ceil((text?.length ?? 0) / 32));
      fixed = literal === null ? invalidInterpolationValue : text;
    }

    if (candidates.length === 0) return undefined;

    if (
      !source.mayBeAbsent &&
      candidates.length === 1 &&
      candidates[0]?.kind === "scalar" &&
      candidates[0].literal !== undefined
    ) {
      return fixed;
    }

    if (this.requireConcrete) return part;

    return reject("incomplete", "A deferred CUE interpolation needs a concrete scalar operand", path, [span]);
  }

  private predicate(
    frame: StructFrame,
    reference: PredicateReference,
    path: Path,
  ): { constraint: Choice; pending?: PredicateReference } {
    const { span } = reference;
    const state = { pending: false, impossible: false };
    const nonBoolean = new Set<ComparisonOperand>();
    const resolve = (operand: ComparisonOperand, structural = false): ComparisonOperand => {
      if (arithmeticSource(operand)) {
        const result = this.finalValidation
          ? runFinalArithmetic(operand.steps, (source) => this.finalArithmeticInput(frame, source, path), this.budget,
              (call) => this.finalArithmeticCall(frame, call, path))
          : runArithmetic(operand.steps, (source) => this.arithmeticInput(frame, source, path), this.budget,
              (call) => this.arithmeticCall(frame, call, path));
        if (result === incompleteArithmetic || (typeof result === "object" && "input" in result)) {
          state.pending = true;
          return operand;
        }

        state.impossible ||= result === undefined;
        return arithmeticScalar(result, operand.span);
      }

      if (isNestedScalarCall(operand)) {
        const result = resolveScalarInvocation(operand, this.budget, this.scalarArgumentReaders(frame, path), this.finalValidation);
        if (typeof result === "symbol" || isNestedScalarCall(result)) {
          if (!this.finalValidation && typeof result === "symbol") {
            return reject("incomplete", "A CUE predicate needs a concrete scalar call result", path, [operand.span]);
          }

          state.pending = true;
          return operand;
        }

        state.impossible ||= result === undefined;
        return result;
      }

      if (!scalarSource(operand)) return operand;

      if (operand.operation === "length") {
        const length = this.lengthOperand(frame, operand, path);
        if (length === "live") {
          state.pending = true;
          return operand;
        }

        state.impossible ||= length === undefined;
        return length;
      }

      const located = this.source(frame, operand, path, "predicate");
      const candidates = this.requireConcrete
        ? located.value.branches
        : presentOperandBranches(located.value, (units) => {
            this.budget.consume(operand.span, units);
          });
      this.budget.consume(operand.span, candidates.length);
      const first = candidates[0];
      if (first === undefined) return undefined;

      if (candidates.some((item) => item.kind !== "scalar")) {
        if (!structural) {
          return reject("unsupported", "A deferred CUE predicate requires scalar operands", path, [operand.span]);
        }

        // A compiled operand must read the supplied value, including any extra fields.
        if (this.requireConcrete) {
          state.pending = true;
          return operand;
        }

        if (located.mayBeAbsent) {
          return reject("incomplete", "A CUE equality operand needs a supplied value", path, [operand.span]);
        }

        const at = located.path.length;
        const materialized = this.resolve(located.value, located.path, located.parent, at);
        const concrete = concreteOperand(materialized, this.budget, operand.span, at, (field) =>
          this.pendingFinalFields?.has(field) === true,
        );
        state.impossible ||= concrete === undefined;
        return concrete?.kind === "scalar" ? concrete.literal : concrete;
      }

      if (
        first.kind === "scalar" &&
        first.literal !== undefined &&
        !located.mayBeAbsent &&
        candidates.every((item) => {
          if (item.kind !== "scalar" || item.labelTerms !== undefined) return false;

          if (typeof item.literal === "string" && typeof first.literal === "string") {
            this.budget.consume(operand.span, Math.ceil(Math.min(item.literal.length, first.literal.length) / 32));
          }

          return sameScalar(item.literal, first.literal);
        })
      ) {
        return first.literal;
      }

      if (this.requireConcrete || this.finalValidation) {
        state.pending = true;
        if (this.finalValidation && !located.mayBeAbsent && candidates.length === 1 &&
          first.kind === "scalar" && first.type !== "bool" && first.type !== "any") {
          nonBoolean.add(operand);
        }

        return operand;
      }

      return reject("incomplete", "A deferred CUE predicate needs a concrete scalar operand", path, [operand.span]);
    };
    const original = reference.plan;
    const plan = mapPredicateOperands(original, (operand, structural) => {
      try {
        return resolve(operand, structural);
      } catch (error) {
        if (!this.finalValidation || !(error instanceof CueError) || error.diagnostic.code !== "incomplete") throw error;

        state.pending = true;
        return operand;
      }
    }, (source, units) => {
      this.budget.consume(source, units);
    });
    const sources = [span];
    if (state.impossible) return { constraint: { branches: [], sources } };

    if (state.pending && !this.finalValidation) {
      return {
        constraint: choice({ kind: "scalar", type: "bool", sources }),
        pending: plan === original ? reference : { ...reference, plan },
      };
    }

    const result = this.finalValidation
      ? runFinalPredicate(plan, this.budget, (operand) => nonBoolean.has(operand))
      : runPredicate(plan, () => fail("reference", "Unexpected CUE predicate source", span), this.budget);
    if (result === incompletePredicate) {
      return { constraint: choice({ kind: "scalar", type: "any", sources }), pending: reference };
    }

    return {
      constraint:
        result === undefined
          ? { branches: [], sources }
          : choice({ kind: "scalar", type: "bool", literal: result, sources }),
    };
  }

  private finalArithmeticInput(
    frame: StructFrame,
    reference: OperandReference,
    path: Path,
    preserveSpelling = false,
    directBound = false,
  ): FinalArithmeticInput | undefined {
    try {
      if (reference.operation === "length") {
        const length = this.lengthOperand(frame, reference, path, true);
        if (length === "live") return incompleteArithmetic;

        return length === undefined ? undefined : exactNumber(length, false, undefined);
      }

      const source = this.source(frame, reference, path, "bound");
      const operands = presentOperandBranches(source.value, (units) => {
        this.budget.consume(reference.span, units);
      });
      this.budget.consume(reference.span, operands.length);
      if (operands.length === 0) return undefined;

      if (source.mayBeAbsent) return incompleteArithmetic;

      // Final can defer an unknown threshold, but a boolean definition cannot form a bound.
      if (directBound && reference.definitionSteps !== undefined &&
        operands.every((atom) => atom.kind === "scalar" && atom.type === "bool")) return invalidArithmeticOperand;

      const concrete = concreteArithmeticOperand(
        operands,
        this.budget,
        reference.span,
        preserveSpelling ? externalArithmeticSpelling : undefined,
      );
      if (concrete !== undefined) return concrete;

      if (operands.length === 1) {
        const operand = present(operands[0]);
        if (operand.kind !== "scalar" || operand.literal !== undefined) return invalidArithmeticOperand;

        return { pendingKind: operand.type };
      }

      return incompleteArithmetic;
    } catch (error) {
      if (error instanceof CueError && error.diagnostic.code === "incomplete") return incompleteArithmetic;

      throw error;
    }
  }

  private arithmeticInput(
    frame: StructFrame,
    reference: OperandReference,
    path: Path,
    computedBound = false,
    preserveSpelling = false,
  ): ArithmeticInput | undefined {
    if (reference.operation === "length") {
      const length = this.lengthOperand(frame, reference, path, computedBound);

      if (length === "live") return { input: "number" };

      return length === undefined ? undefined : exactNumber(length, false, undefined);
    }

    const { span } = reference;
    const located = this.source(frame, reference, path, computedBound ? "bound" : "arithmetic");
    const candidates = this.requireConcrete
      ? located.value.branches
      : presentOperandBranches(located.value, (units) => {
          this.budget.consume(span, units);
        });

    this.budget.consume(span, candidates.length);
    const first = candidates[0];
    if (first === undefined) return undefined;

    if (preserveSpelling && this.requireConcrete && reference.definitionSteps === undefined &&
      candidates.every((atom) => boundType(atom) === "number")) {
      return { input: "number" };
    }

    if (!located.mayBeAbsent) {
      const operand = concreteArithmeticOperand(
        candidates,
        this.budget,
        span,
        preserveSpelling ? externalArithmeticSpelling : undefined,
      );
      if (operand !== undefined) return operand;
    }

    const type = boundType(first);
    if (this.requireConcrete && type !== undefined && candidates.every((atom) => boundType(atom) === type)) {
      return { input: type };
    }

    return reject(
      this.requireConcrete ? "unsupported" : "incomplete",
      this.requireConcrete
        ? "A deferred CUE arithmetic operand needs a uniformly numeric, string, or byte source"
        : "A deferred CUE arithmetic operand needs a concrete numeric, string, or byte source",
      path,
      [span],
    );
  }

  private bounds(frame: StructFrame, field: FieldValue, references: readonly FieldReference[], path: Path): FieldValue {
    let value = field.value;
    let waiting = false;
    const live: BoundReference[] = [];
    for (const reference of references) {
      if (!isBoundReference(reference)) {
        return reject("unsupported", "Combining a deferred bound with a field alias or length is unsupported", path, [
          reference.span,
        ]);
      }

      const { span, operation } = reference;
      let located: Source;
      try {
        located = this.source(frame, reference, path);
      } catch (error) {
        const indexedIncomplete =
          reference.indexPath !== undefined && error instanceof CueError && error.diagnostic.code === "incomplete";
        if (
          this.finalValidation &&
          (error instanceof IncompleteBound || error instanceof UnresolvedFinalSource || indexedIncomplete)
        ) {
          waiting = true;
          continue;
        }

        if (!indexedIncomplete) throw error;

        throw new IncompleteBound(frame.atom, error.diagnostic.message, path, present(error.diagnostic.sources[0]));
      }
      this.checkAlternativeSource(reference, path, located);
      const source = located.value;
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
      const literal = first.kind === "scalar" ? first.literal : undefined;
      if (!located.mayBeAbsent && (isNumeric(literal) || typeof literal === "string" || literal instanceof CueBytes)) {
        const concrete = candidates.every((atom) => {
          if (atom.kind !== "scalar" || first.kind !== "scalar" || atom.type !== first.type) return false;

          if (typeof literal === "string" && typeof atom.literal === "string") {
            this.budget.consume(span, stringOrderWork(literal, atom.literal));
          } else if (literal instanceof CueBytes && atom.literal instanceof CueBytes) {
            this.budget.consume(span, Math.ceil(Math.min(literal.length, atom.literal.length) / 32));
          }

          return sameScalar(atom.literal, literal);
        });
        if (concrete) {
          value = meet(value, choice(bound(operation, literal, span)), this.budget, path.length);
          continue;
        }
      }

      const valueType = boundType(first);
      if (
        !this.requireConcrete &&
        candidates.every((atom) => boundType(atom) !== undefined || (atom.kind === "scalar" && atom.type === "any"))
      ) {
        // An incomplete bound does not impose a kind or comparison during Final.
        if (this.finalValidation) {
          waiting = true;
          continue;
        }

        throw new IncompleteBound(frame.atom, "A deferred CUE bound needs a concrete source", path, span);
      }

      if (valueType === undefined || !candidates.every((atom) => boundType(atom) === valueType)) {
        return reject("unsupported", "A deferred CUE bound requires a uniformly numeric, string, or byte source", path, [
          span,
        ]);
      }

      const orderable = choice({ kind: "scalar", type: valueType, sources: [span] });
      value = meet(value, orderable, this.budget, path.length);
      live.push({ ...reference, valueType });
    }

    if (waiting && value.branches.length > 0) return this.finalPending(field, value);

    return {
      presence: field.presence,
      value,
      ...(live.length > 0 && value.branches.length > 0 ? { references: live } : {}),
    };
  }

  private identifiesAlternatives(branches: readonly Atom[], span: Span): boolean {
    const spend = (units?: number) => {
      this.budget.consume(span, units);
    };

    if (discriminator(branches, spend) !== undefined || guardDiscriminator(branches, spend) !== undefined) return true;

    if (!branches.every((branch) => branch.kind === "struct" && branch.conditionalGuards !== undefined)) return false;

    for (const [index, left] of branches.entries()) {
      for (let other = index + 1; other < branches.length; other++) {
        spend();
        const right = present(branches[other]);
        if (!this.disjointOrderedGuards(left, right, span)) return false;
      }
    }

    return true;
  }

  private disjointOrderedGuards(left: Atom, right: Atom, span: Span): boolean {
    if (left.kind !== "struct" || right.kind !== "struct") return false;

    for (const [name, guard] of left.conditionalGuards ?? []) {
      this.budget.consume(span);
      if (guard.ordered !== true || right.conditionalGuards?.get(name)?.ordered !== true) continue;

      const a = left.fields.get(name);
      const b = right.fields.get(name);
      if (a === undefined || b === undefined || a.presence === "optional" || b.presence === "optional") continue;

      if (meet(a.value, b.value, this.budget).branches.length === 0) return true;

      for (const first of a.references ?? []) {
        if (!isBoundReference(first)) continue;

        const opposite = oppositeBound[first.operation];
        for (const second of b.references ?? []) {
          this.budget.consume(span, fieldReferenceSteps(first) + fieldReferenceSteps(second));
          if (second.operation === opposite && sameFieldReference({ ...first, operation: opposite }, second)) {
            return true;
          }
        }
      }
    }

    return false;
  }

  private checkAlternativeCoverage(destination: Path, span: Span, composite: boolean): void {
    for (const alternative of this.untagged) {
      for (const peer of alternative.branches) {
        this.budget.consume(span);
        if (
          peer === alternative.current ||
          this.excludedByRequiredField(alternative.current, peer, span) ||
          (!composite && this.coversRegularFields(alternative.current, peer, span, 0))
        ) {
          continue;
        }

        // An input accepted by the peer can leave this arm free to add fields.
        // In CUE the resulting alternatives may remain distinct after export.
        reject(
          "unsupported",
          "Overlapping CUE alternatives can fill different fields",
          destination,
          [span],
        );
      }
    }
  }

  private excludedByRequiredField(current: Atom, peer: Atom, span: Span): boolean {
    if (this.disjointContainers(current, peer)) return true;

    if (current.kind !== "struct" || peer.kind !== "struct" || current.conditionalGuards !== undefined) return false;

    for (const [name, field] of peer.fields) {
      this.budget.consume(span);
      if (field.presence === "optional") continue;

      if (!permitsLabel(current, name, this.budget)) return true;

      const source = current.fields.get(name);
      if (
        source !== undefined &&
        source.value.branches.every((left) =>
          field.value.branches.every((right) => {
            this.budget.consume(span);

            return this.disjointContainers(left, right);
          }),
        )
      ) {
        return true;
      }
    }

    return false;
  }

  private disjointContainers(left: Atom, right: Atom): boolean {
    return (left.kind === "list" && right.kind === "struct") || (left.kind === "struct" && right.kind === "list");
  }

  private coversRegularFields(current: Atom, peer: Atom, span: Span, depth: number): boolean {
    this.budget.consume(span);
    if (depth > limits.depth) fail("limit", "CUE alternative field proof exceeded the nesting limit", span);

    if (current === peer || current.kind === "scalar") return true;

    const covered = (source: Choice, target: Choice | undefined) =>
      source.branches.every((shape) => {
        this.budget.consume(span);

        return target === undefined
          ? shape.kind === "scalar"
          : target.branches.every((branch) => this.coversRegularFields(shape, branch, span, depth + 1));
      });

    if (current.kind === "list" && peer.kind === "list") {
      if (listLengthRange(current)[0] > listLengthRange(peer)[0]) return false;

      for (const [index, item] of current.prefix.entries()) {
        const other = peer.prefix[index] ?? peer.rest;
        if (other !== undefined && !covered(item, other)) return false;
      }

      const tail = current.rest;
      if (tail === undefined) return true;

      for (let index = current.prefix.length; index < peer.prefix.length; index++) {
        if (!covered(tail, peer.prefix[index])) return false;
      }

      return peer.rest === undefined || covered(tail, peer.rest);
    }

    if (current.kind !== "struct" || peer.kind !== "struct" || current.conditionalGuards !== undefined) return false;

    const scalarPattern = (value: Choice) => covered(value, undefined);
    if (
      (current.pattern !== undefined && !scalarPattern(current.pattern)) ||
      current.labelRules?.some(({ value }) => !scalarPattern(value)) === true
    ) {
      return false;
    }

    for (const [name, field] of current.fields) {
      this.budget.consume(span);
      const other = peer.fields.get(name);
      if (field.presence === "regular" && (other === undefined || other.presence === "optional")) return false;

      if (other !== undefined || permitsLabel(peer, name, this.budget)) {
        if (!covered(field.value, other?.value)) return false;
      }
    }

    return true;
  }

  private checkAlternativeSource(reference: BoundReference, destination: Path, source: Source): void {
    if (!this.requireConcrete) return;

    for (const alternative of this.untagged) {
      const prefix = alternative.path.length;
      if (destination.length === prefix + 1) continue;

      this.budget.consume(reference.span, 1 + source.path.length);
      const inside = alternative.path.every((part, index) => source.path[index] === part);

      if (!inside && !source.mayBeAbsent) continue;

      const selectors = source.path.slice(prefix);
      if (source.pendingIndex !== true && inside &&
        alternative.branches.every((branch) => this.requiresPath(branch, selectors, 0, reference.span))
      ) {
        continue;
      }

      reject(
        "unsupported",
        "A nested CUE bound in an untagged alternative needs a source required by every arm",
        destination,
        [reference.span],
      );
    }
  }

  private requiresPath(atom: Atom, selectors: Path, index: number, span: Span): boolean {
    this.budget.consume(span);
    const key = selectors[index];
    let value: Choice | undefined;
    if (atom.kind === "struct" && typeof key === "string") {
      const field = atom.fields.get(key);
      if (field?.presence !== "optional") value = field?.value;
    } else if (atom.kind === "list" && typeof key === "number") {
      const [minimum] = listLengthRange(atom);
      if (key >= 0 && key < minimum) value = atom.prefix[key] ?? atom.rest;
    }

    if (!value || value.branches.length === 0) return false;

    return (
      index + 1 === selectors.length ||
      value.branches.every((branch) => this.requiresPath(branch, selectors, index + 1, span))
    );
  }

  private alias(frame: StructFrame, field: FieldValue, reference: DirectReference, path: Path): FieldValue {
    const span = reference.span;
    const references = present(field.references);
    if (references.every((item): item is AliasReference =>
      item.operation === undefined && (item.hidden !== undefined || item.definitionSteps !== undefined),
    )) {
      const initial = { presence: field.presence, value: field.value };
      return references.reduce<FieldValue>((result, item) => this.namespaceAlias(frame, result, item, path), initial);
    }

    if (!references.every((other) => sameFieldReference(reference, other)) || field.value.branches.length > 1) {
      return reject(
        "unsupported",
        "Deferred field references require a single source and no destination disjunction",
        path,
        [span],
      );
    }

    if (this.requireConcrete && reference.operation === undefined && reference.packageReceiver === true) {
      return reject("unsupported", "A live package-qualified CUE alias requires its original package receiver", path, [
        span,
      ]);
    }

    if (reference.operation === "length") return this.length(frame, field, reference, path);

    const indexed = reference.operation === undefined && reference.indexPath !== undefined;
    const selection = indexed ? this.indexedAlias(frame, reference, path) : reference;

    if (selection === undefined) return { presence: field.presence, value: { branches: [], sources: [span] } };

    const source = "pending" in selection ? selection : this.source(frame, selection, path, "alias");
    const constraint = source.value;
    if (constraint === undefined) return { ...field, references: [reference] };

    this.budget.consume(span, constraint.branches.length);
    const copy: CompositeCopy = { copiesStruct: false, unsupportedShape: false, unresolvedStructural: false };
    if (constraint.branches.some((branch) => branch.kind !== "scalar")) {
      this.checkCompositeAlias(
        constraint,
        field.value,
        path,
        span,
        reference.operation === undefined && reference.closedDestination === true,
        copy,
      );
    }

    const pending = "pending" in source;
    if (pending && (!copy.copiesStruct || copy.unsupportedShape)) return { ...field, references: [reference] };

    const first = constraint.branches[0];
    const live =
      this.requireConcrete &&
      first !== undefined &&
      (pending ||
        source.mayBeAbsent ||
        constraint.branches.length !== 1 ||
        first.kind !== "scalar" ||
        first.labelTerms !== undefined ||
        !("literal" in first));
    const transferred =
      copy.copiesStruct && !this.requireConcrete && this.copyUsesRecursiveClosure(frame, span)
        ? this.closeAliasValue(constraint, path, path.length, span)
        : constraint;
    const value = meet(transferred, field.value, this.budget, path.length);
    if ("pendingFinal" in source && value.branches.length > 0) return this.finalPending(field, value);

    const prepared = copy.copiesStruct
      ? {
          ...reference,
          copiesStruct: true as const,
          ...(copy.unsupportedShape ? {} : { checkStructCopy: true as const }),
        }
      : reference;

    return {
      presence: field.presence,
      value,
      ...(live && value.branches.length > 0 ? { references: [prepared] } : {}),
    };
  }

  private namespaceAlias(frame: StructFrame, field: FieldValue, reference: AliasReference, path: Path): FieldValue {
    const span = reference.span;
    const source = this.source(frame, reference, path, "alias");
    const value = source.value;
    if (this.requireConcrete && source.mayBeAbsent) {
      const member = reference.definitionSteps === undefined ? "hidden CUE alias" : "CUE definition alias";
      return reject("unsupported", `A deferred ${member} needs a present receiver`, path, [span]);
    }

    let references = field.references;
    if (this.requireConcrete && source.projected) {
      if (reference.definitionSteps === undefined || value.branches.some((atom) => atom.kind !== "scalar")) {
        return reject("unsupported", "A compiled namespace projection needs a scalar definition", path, [span]);
      }

      references = [...(references ?? []), reference];
    }

    let constraint = value;
    if (value.branches.some((atom) => atom.kind !== "scalar")) {
      const copy: CompositeCopy = { copiesStruct: false, unsupportedShape: false, unresolvedStructural: false };
      this.checkCompositeAlias(value, field.value, path, span, reference.closedDestination === true, copy);
      if (this.copyUsesRecursiveClosure(frame, span)) {
        constraint = this.closeAliasValue(value, path, path.length, span);
      }
    }

    return {
      presence: field.presence,
      value: meet(constraint, field.value, this.budget, path.length),
      ...(references === undefined ? {} : { references }),
    };
  }

  private checkCompositeAlias(
    source: Choice,
    destination: Choice,
    path: Path,
    span: Span,
    closedDestination: boolean,
    copy: CompositeCopy,
  ): void {
    const first = source.branches[0];
    if (source.branches.length !== 1 || first === undefined) {
      reject("unsupported", "A composite CUE alias needs an unambiguous source", path, [span]);
    }

    this.checkAliasValue(source, path, path.length, span, copy);
    if (copy.copiesStruct && copy.unresolvedStructural) {
      reject("unsupported", "A composite CUE alias needs unambiguous nested structural sources", path, [span]);
    }

    if (
      copy.copiesStruct &&
      (closedDestination || this.hasClosedAliasDestination(destination, path, path.length, span))
    ) {
      reject("unsupported", "A composite CUE alias with a closed destination needs shared closure", path, [span]);
    }
  }

  private hasClosedAliasDestination(destination: Choice, path: Path, depth: number, span: Span): boolean {
    this.budget.consume(span, 1 + destination.branches.length);
    if (depth > limits.depth) {
      reject("limit", "CUE composite alias nesting limit exceeded", path, [span]);
    }

    const visit = (value: Choice): boolean => this.hasClosedAliasDestination(value, path, depth + 1, span);
    for (const atom of destination.branches) {
      if (atom.kind === "struct") {
        if (atom.closed) return true;

        for (const field of atom.fields.values()) {
          if (visit(field.value)) return true;
        }

        if (atom.pattern && visit(atom.pattern)) return true;

        for (const rule of atom.labelRules ?? []) {
          if (visit(rule.value)) return true;
        }
      } else if (atom.kind === "list" && (atom.prefix.some(visit) || (atom.rest && visit(atom.rest)))) {
        return true;
      }
    }

    return false;
  }

  private checkAliasValue(source: Choice, path: Path, depth: number, span: Span, copy: CompositeCopy): void {
    this.budget.consume(span, 1 + source.branches.length);
    if (depth > limits.depth) {
      reject("limit", "CUE composite alias nesting limit exceeded", path, [span]);
    }

    const visit = (part: Choice): void => {
      this.checkAliasValue(part, path, depth + 1, span, copy);
    };
    for (const atom of source.branches) {
      if (atom.kind !== "scalar" && source.branches.length > 1) copy.unresolvedStructural = true;

      if (atom.kind === "struct") {
        copy.copiesStruct = true;
        if (!atom.closed && atom.pattern === undefined) copy.unsupportedShape = true;

        if (
          (atom.definitions?.size ?? 0) > 0 ||
          atom.labelRules?.some((rule) => rule.bindings !== undefined) === true
        ) {
          reject(
            "unsupported",
            "A composite CUE alias needs a source without nested definitions or label bindings",
            path,
            [span],
          );
        }

        for (const field of atom.fields.values()) {
          if (field.references !== undefined) {
            reject("unsupported", "A composite CUE alias cannot rebind references inside its source", path, [span]);
          }

          visit(field.value);
        }

        if (atom.pattern) visit(atom.pattern);

        for (const rule of atom.labelRules ?? []) visit(rule.value);
      } else if (atom.kind === "list") {
        for (const item of atom.prefix) visit(item);

        if (atom.rest) visit(atom.rest);
      } else if (atom.kind === "recursive") {
        reject("unsupported", "A composite CUE alias cannot copy a recursive schema", path, [span]);
      } else if (atom.type === "any" || atom.labelTerms !== undefined) {
        copy.unsupportedShape = true;
      }
    }
  }

  private copyUsesRecursiveClosure(destination: StructFrame, span: Span): boolean {
    for (let frame: StructFrame | undefined = destination; frame; frame = frame.parent) {
      this.budget.consume(span);
      if (frame.atom.recursivelyClosed === true) return true;
    }

    return false;
  }

  private closeAliasValue(source: Choice, path: Path, depth: number, span: Span): Choice {
    this.budget.consume(span, 1 + source.branches.length);
    if (depth > limits.depth) reject("limit", "CUE composite alias nesting limit exceeded", path, [span]);

    const visit = (part: Choice): Choice => this.closeAliasValue(part, path, depth + 1, span);
    let replacements: Map<Atom, Atom> | undefined;
    for (const atom of source.branches) {
      let replacement = atom;
      if (atom.kind === "struct") {
        let fields: Map<string, FieldValue> | undefined;
        for (const [key, field] of atom.fields) {
          const value = visit(field.value);
          if (value !== field.value) {
            fields ??= new Map(atom.fields);
            fields.set(key, { ...field, value });
          }
        }

        const pattern = atom.pattern && visit(atom.pattern);
        const rules = atom.labelRules?.map((rule) => {
          const value = visit(rule.value);
          return value === rule.value ? rule : { ...rule, value };
        });
        if (
          !atom.closed ||
          fields ||
          pattern !== atom.pattern ||
          rules?.some((rule, index) => rule !== atom.labelRules?.[index]) === true
        ) {
          replacement = closeLabels({
            ...atom,
            fields: fields ?? atom.fields,
            pattern,
            ...(rules === undefined ? {} : { labelRules: rules }),
          });
        }
      } else if (atom.kind === "list" && inheritsListClosure(atom)) {
        const prefix = atom.prefix.map(visit);
        const rest = atom.rest && visit(atom.rest);
        if (rest !== atom.rest || prefix.some((item, index) => item !== atom.prefix[index])) {
          replacement = { ...atom, prefix, rest };
        }
      }

      if (replacement !== atom) {
        replacements ??= new Map(source.branches.map((original) => [original, original]));
        replacements.set(atom, replacement);
      }
    }

    return replacements ? replaceBranches(source, [...replacements.values()], replacements, this.budget) : source;
  }

  private finalListCallIndex<T extends PathReference>(
    frame: StructFrame,
    reference: T,
    path: Path,
    projection: "reduction" | "listTransform",
  ): Omit<T, "indexPath"> | undefined {
    const { indexPath, ...base } = reference;
    const { name, span, scope } = reference;
    const selectors = [...(reference.selectors ?? [])];
    const undecided = (at: Span): never => {
      throw new ListCallIndexPhaseError({
        code: "unsupported",
        message: projection === "reduction"
          ? "CUE Final needs a resolved dynamic list reducer receiver and index"
          : "CUE Final needs a resolved dynamic list transform receiver and index",
        path: diagnosticPath(path),
        sources: [at],
      });
    };
    for (const step of present(indexPath)) {
      if (typeof step !== "object") {
        selectors.push(step);
        continue;
      }

      const receiver = this.source(frame, { name, span, selectors, ...(scope === undefined ? {} : { scope }) }, path, projection);
      if (receiver.value.branches.length === 0) return undefined;

      if (receiver.mayBeAbsent || receiver.pendingFinal || receiver.pendingIndex) return undecided(step.span);

      const container = builtinOperand(receiver.value, this.budget, step.span);
      if (container?.kind !== "list" && container?.kind !== "struct") return undecided(step.span);

      let key: string | number | undefined;
      if ("plan" in step) {
        const value = runFinalArithmetic(step.plan, (operand) => this.finalArithmeticInput(frame, operand, path), this.budget);
        if (value === incompleteArithmetic) return undecided(step.span);

        key = arithmeticIndexKey(value);
      } else {
        const read = this.source(frame, step, path, projection);
        if (read.value.branches.length === 0) return undefined;

        if (read.mayBeAbsent || read.pendingFinal || read.pendingIndex) return undecided(step.span);

        const atom = builtinOperand(read.value, this.budget, step.span);
        if (atom === undefined || (atom.kind === "scalar" && atom.literal === undefined)) return undecided(step.span);

        if (atom.kind === "scalar") {
          if (typeof atom.literal === "string") key = atom.literal;
          else if (atom.type === "int" && typeof atom.literal === "number" && atom.literal >= 0) key = atom.literal;
        }
      }

      if (key === undefined) return reject("type", "Invalid CUE index key", path, [step.span]);

      if (typeof key === "string") this.budget.consume(step.span, Math.ceil(key.length / 32));

      selectors.push(key);
    }

    return { ...base, selectors };
  }

  private indexedAlias<T extends PathReference>(
    frame: StructFrame,
    reference: T,
    path: Path,
  ): Omit<T, "indexPath"> | PendingIndex | undefined {
    const { indexPath, ...base } = reference;
    const prefix = [...(reference.selectors ?? [])];
    let tail: IndexedStep[] | undefined;
    for (const step of present(indexPath)) {
      const key = typeof step === "object" ? this.indexKey(frame, step, path) : step;
      if (key === undefined) return undefined;

      if (key === pendingIndexKey) {
        (tail ??= []).push(step);
      } else if (tail) {
        tail.push(key);
      } else {
        prefix.push(key);
      }
    }

    const selected = { ...base, selectors: prefix };
    if (tail === undefined) return selected;

    const { name, span, scope } = reference;
    const container = { name, span, selectors: prefix, ...(scope === undefined ? {} : { scope }) };
    const receiver = this.source(frame, container, path, "indexReceiver");
    if (receiver.projected !== true) this.checkIndexedReceivers(receiver.value, path, reference.span);

    if (receiver.value.branches.length === 0) return undefined;

    const suffix = tail.slice(1);
    const shapes = receiver.value.branches.map((container) =>
      this.inspectIndexedReceiver(container, suffix, path, reference.span),
    );
    const value = this.uniformIndexedChoice(shapes, reference.span);
    return value === undefined ? { pending: true } : { pending: true, value };
  }

  private indexKey(
    frame: StructFrame,
    operand: IndexKey,
    path: Path,
  ): string | number | typeof pendingIndexKey | undefined {
    const { span } = operand;
    let key: string | number | typeof pendingIndexKey | undefined;
    if ("plan" in operand) {
      try {
        const result = runArithmetic(operand.plan, (source) => this.arithmeticInput(frame, source, path), this.budget);
        key = typeof result === "object" && "input" in result ? pendingIndexKey : arithmeticIndexKey(result);
      } catch (error) {
        if (error instanceof CueError && error.diagnostic.path.length === 0) {
          return reject(error.diagnostic.code, error.diagnostic.message, path, error.diagnostic.sources);
        }

        throw error;
      }
    } else {
      key = this.directIndexKey(frame, operand, path);
    }

    if (key === pendingIndexKey && !this.requireConcrete) {
      return reject("incomplete", "A live CUE index needs a concrete key", path, [span]);
    }

    if (typeof key === "string") this.budget.consume(span, Math.ceil(key.length / 32));

    return key;
  }

  private directIndexKey(
    frame: StructFrame,
    operand: PathReference,
    path: Path,
  ): string | number | typeof pendingIndexKey | undefined {
    const source = this.source(frame, operand, path, "alias");
    const { span } = operand;
    const candidates = this.requireConcrete
      ? source.value.branches
      : presentOperandBranches(source.value, (units) => {
          this.budget.consume(span, units);
        });
    this.budget.consume(span, candidates.length);
    const first = candidates[0];
    if (!first) return undefined;

    const key = first.kind === "scalar" ? first.literal : undefined;
    const fixed =
      first.kind === "scalar" &&
      first.labelTerms === undefined &&
      key !== undefined &&
      candidates.every((candidate) => {
        if (candidate.kind !== "scalar" || candidate.type !== first.type || candidate.labelTerms !== undefined) {
          return false;
        }

        if (typeof key === "string" && typeof candidate.literal === "string") {
          this.budget.consume(span, Math.ceil(Math.min(key.length, candidate.literal.length) / 32));
        }

        return candidate.literal === key;
      });
    if (!fixed || source.mayBeAbsent) return pendingIndexKey;

    if (typeof key === "string") return key;

    if (typeof key === "number" && first.type === "int" && Number.isSafeInteger(key) && key >= 0) return key;

    return undefined;
  }

  private checkIndexedReceivers(value: Choice, path: Path, span: Span, suffix = false): void {
    if (
      (suffix && value.pendingListDefaults !== undefined) ||
      (value.branches.length > 1 &&
        !this.identifiesAlternatives(value.branches, span))
    ) {
      return reject(
        "unsupported",
        suffix
          ? "A live CUE index needs an unambiguous receiver along its suffix"
          : "A live CUE index needs an unambiguous receiver",
        path,
        [span],
      );
    }
  }

  private uniformIndexedChoice(values: readonly (Choice | undefined)[], span: Span): Choice | undefined {
    let result = values[0];
    for (const value of values.slice(1)) {
      this.budget.consume(span);
      result = this.joinIndexedResults(result, value, span);
      if (result === undefined) return undefined;
    }

    return result?.branches.length === 1 ? result : undefined;
  }

  private joinIndexedResults(left: Choice | undefined, right: Choice | undefined, span: Span): Choice | undefined {
    const a = left?.branches[0];
    const b = right?.branches[0];
    if (left?.branches.length !== 1 || right?.branches.length !== 1 || a === undefined || b === undefined) {
      return undefined;
    }

    if (sameAlternative(a, b, this.budget, span, "constraints")) return left;

    // Different scalar contracts can still establish the kind of an operand.
    if (a.kind !== "scalar" || b.kind !== "scalar" || a.labelTerms !== undefined || b.labelTerms !== undefined) {
      return undefined;
    }

    let type = a.type;
    if (a.type !== b.type) {
      if (boundType(a) !== "number" || boundType(b) !== "number") return undefined;

      type = "number";
    }

    return choice({ kind: "scalar", type, sources: [span] });
  }

  private inspectIndexedReceiver(
    container: Atom,
    suffix: readonly IndexedStep[],
    path: Path,
    span: Span,
  ): Choice | undefined {
    this.budget.consume(span);
    let depths = this.indexProofs.get(container);
    if (!depths) {
      depths = new Map();
      this.indexProofs.set(container, depths);
    }

    let proof = depths.get(path.length);
    if (!proof) {
      proof = new IndexedProof();
      depths.set(path.length, proof);
    }

    for (const step of suffix) {
      const key = typeof step === "object" ? pendingIndexKey : step;
      this.budget.consume(span, typeof key === "string" ? 1 + Math.ceil(key.length / 32) : 1);
      let tail: IndexedProof | undefined = proof.suffixes.get(key);
      if (!tail) {
        tail = new IndexedProof();
        proof.suffixes.set(key, tail);
      }

      proof = tail;
    }

    if (!proof.inspected) {
      proof.value = this.proveIndexedShape(container, suffix, path, span);
      proof.inspected = true;
    }

    return proof.value;
  }

  private proveIndexedShape(
    container: Atom,
    suffix: readonly IndexedStep[],
    path: Path,
    span: Span,
  ): Choice | undefined {
    // The runtime rule reads the concrete selection. Project its constraints only when
    // every possible key leads to the same complete schema at the end of the path.
    let uniform =
      container.kind === "list" ||
      (container.kind === "struct" &&
        (container.closed || container.pattern !== undefined) &&
        container.labelRules === undefined &&
        container.labelClosures?.some((closure) => closure.matchers.length > 0) !== true);
    let representative: Choice | undefined;
    const inspect = (candidate: Choice): void => {
      this.budget.consume(span);
      const selected = this.inspectIndexedSuffix(candidate, suffix, path, span);
      if (!uniform) return;

      const atom = selected?.branches[0];
      if (selected?.branches.length !== 1 || atom === undefined) {
        uniform = false;
      } else if (representative === undefined) {
        representative = selected;
      } else {
        representative = this.joinIndexedResults(representative, selected, span);
        uniform = representative !== undefined;
      }
    };

    if (!uniform && suffix.length === 0) return undefined;

    if (container.kind === "struct") {
      for (const field of container.fields.values()) {
        if (field.references !== undefined) uniform = false;

        inspect(field.value);
        if (!uniform && suffix.length === 0) return undefined;
      }

      if (container.pattern) inspect(container.pattern);

      for (const rule of container.labelRules ?? []) inspect(rule.value);
    } else if (container.kind === "list") {
      for (const item of container.prefix) {
        inspect(item);
        if (!uniform && suffix.length === 0) return undefined;
      }

      if (container.rest) inspect(container.rest);
    }

    return uniform ? representative : undefined;
  }

  private inspectIndexedSuffix(
    source: Choice,
    suffix: readonly IndexedStep[],
    path: Path,
    span: Span,
  ): Choice | undefined {
    let current: Choice | undefined = source;
    let provable = true;
    for (const [index, key] of suffix.entries()) {
      if (!current) return undefined;

      this.budget.consume(span, 1 + current.branches.length);
      this.checkIndexedReceivers(current, path, span, true);
      if (current.branches.length > 1) {
        const remaining = suffix.slice(index);
        const leaves = current.branches.map((atom) => this.inspectIndexedSuffix(choice(atom), remaining, path, span));
        return provable ? this.uniformIndexedChoice(leaves, span) : undefined;
      }

      const atom: Atom | undefined = current.branches[0];
      if (typeof key === "object") {
        if (atom === undefined) return undefined;

        const selected = this.inspectIndexedReceiver(atom, suffix.slice(index + 1), path, span);
        return provable ? selected : undefined;
      }

      if (atom?.kind === "struct" && typeof key === "string") {
        const field = atom.fields.get(key);
        if (field?.references !== undefined || atom.labelRules !== undefined) provable = false;

        current = field?.value ?? labelConstraint(key, atom.pattern, atom.labelRules, this.budget, path.length);
      } else if (atom?.kind === "list" && typeof key === "number") {
        current = atom.prefix[key] ?? atom.rest;
      } else {
        return undefined;
      }
    }

    return provable ? current : undefined;
  }

  private length(frame: StructFrame, field: FieldValue, reference: LengthReference, path: Path): FieldValue {
    const length = this.prepareLength(frame, reference, path);
    if (this.finalValidation && length.live) return this.finalPending(field, field.value);

    const value = meet(length.constraint, field.value, this.budget, path.length);

    return {
      presence: field.presence,
      value,
      ...(length.live && value.branches.length > 0 ? { references: [reference] } : {}),
    };
  }

  private lengthOperand(
    frame: StructFrame,
    reference: LengthReference,
    path: Path,
    computedBound = false,
  ): number | "live" | undefined {
    const { constraint, live } = this.prepareLength(frame, reference, path, computedBound);
    if (live) return "live";

    const atom = constraint.branches[0];

    return atom?.kind === "scalar" && typeof atom.literal === "number" ? atom.literal : undefined;
  }

  private prepareLength(
    frame: StructFrame,
    reference: LengthReference,
    path: Path,
    computedBound = false,
  ): { constraint: Choice; live: boolean } {
    const { span } = reference;
    const source = this.source(frame, reference, path, computedBound && this.finalValidation ? "bound" : "length");
    // Counting a concrete container's fields or items doesn't read their values.
    const binding =
      !this.requireConcrete && source.value.branches.length > 1
        ? this.resolve(source.value, source.path, source.parent, source.path.length)
        : source.value;
    const atom = binding.branches[0];
    if (
      this.requireConcrete &&
      (binding.branches.length > 1 ||
        (atom?.kind === "struct" && (atom.conditionalGuards !== undefined || atom.deferredConditionalFields === true)))
    ) {
      if (source.projected !== true) this.checkLengthAlternatives(binding, path, span);

      return { constraint: choice({ kind: "scalar", type: "int", sources: [span] }), live: true };
    }

    let selected: Atom | undefined;
    if (
      binding.branches.length === 1 &&
      atom?.kind === "struct" &&
      atom.conditionalGuards === undefined &&
      atom.deferredConditionalFields === true
    ) {
      // Once the guards resolve, length needs only the selected field names.
      const shape = { ...atom };
      delete shape.deferredConditionalFields;
      selected = shape;
    } else {
      selected = builtinOperand(binding, this.budget, span);
    }

    if (
      this.inspectingDefinition &&
      ((selected === undefined && binding.branches.length > 0) ||
        (selected?.kind === "scalar" &&
          selected.literal === undefined &&
          (selected.type === "any" || selected.type === "string")))
    ) {
      return reject("incomplete", "A deferred CUE length needs a concrete source", path, [span]);
    }

    if (
      this.finalValidation &&
      binding.branches.length > 0 &&
      (source.mayBeAbsent ||
        selected === undefined ||
        (selected.kind === "list" && selected.lengthBounds?.withoutShape === true) ||
        (selected.kind === "scalar" && selected.literal === undefined &&
          (selected.type === "string" || selected.type === "bytes" || selected.type === "any")))
    ) {
      return { constraint: choice({ kind: "scalar", type: "any", sources: [span] }), live: true };
    }

    const live =
      this.requireConcrete &&
      binding.branches.length > 0 &&
      (source.mayBeAbsent || binding.branches.length !== 1 || !fixedLength(selected, span, this.budget));
    if (live && source.projected !== true) this.checkLengthAlternatives(binding, path, span);

    const constraint = live
      ? choice({ kind: "scalar", type: "int", sources: [span] })
      : builtinLength(selected, span, this.budget);
    return { constraint, live };
  }

  private checkLengthAlternatives(value: Choice, path: Path, span: Span): void {
    if (value.branches.length < 2) return;

    this.budget.consume(span, value.branches.length);
    const records = value.branches.filter(
      (atom) => atom.kind === "struct" || (atom.kind === "scalar" && atom.type === "any"),
    );
    if (
      records.length > 1 &&
      records.some((atom) => atom.kind === "struct") &&
      !this.identifiesAlternatives(records, span)
    ) {
      reject("unsupported", "A live CUE length needs unambiguous struct source alternatives", path, [span]);
    }
  }

  private source(
    frame: StructFrame,
    reference: DirectReference,
    destination: Path,
    preparePath?:
      "alias" | "arithmetic" | "bound" | "fieldChoice" | "indexReceiver" | "interpolation" | "length" | "marshal" | "membership" | "predicate" | "reduction" | "listTransform",
  ): Source {
    if (reference.indexPath !== undefined) {
      const selected = this.finalValidation && (preparePath === "reduction" || preparePath === "listTransform")
        ? this.finalListCallIndex(frame, reference, destination, preparePath)
        : this.indexedAlias(frame, reference, destination);
      if (selected === undefined || "pending" in selected) {
        const sources = [reference.span];
        const value = selected === undefined
          ? { branches: [], sources }
          : selected.value ?? choice({ kind: "scalar", type: "any", sources });

        return {
          value,
          path: destination,
          parent: frame,
          mayBeAbsent: true,
          ...(selected === undefined ? {} : { pendingIndex: true }),
        };
      }

      return this.source(frame, selected, destination, isBoundReference(reference) ? "bound" : preparePath);
    }

    const { scope, span, name } = reference;
    let owner = frame;
    while (scope !== undefined && owner.atom.lexicalScopes?.has(scope) !== true) {
      this.budget.consume(span);
      const parent = owner.parent;
      if (!parent) {
        throw new MissingLexicalSource({
          code: "unsupported",
          message: "The lexical source of a deferred CUE reference is outside the selected value",
          path: diagnosticPath(destination),
          sources: [span],
        });
      }

      owner = parent;
    }

    const prepareSelector = this.requireConcrete && preparePath !== undefined && preparePath !== "arithmetic";
    const acceptShape = this.requireConcrete && (preparePath !== undefined || isBoundReference(reference));
    const acceptRequired = this.requireConcrete && (scope !== undefined || reference.operation === "length");
    const available = (field: FieldValue | undefined): field is FieldValue =>
      field !== undefined &&
      (field.presence === "regular" || acceptShape || (acceptRequired && field.presence === "required"));
    const bound = isBoundReference(reference) ? reference : undefined;
    const unavailable = (message: string): never => {
      if (bound) throw new IncompleteBound(frame.atom, message, destination, span);

      return reject("incomplete", message, destination, [span]);
    };

    const sourcePath = [...owner.path, name];
    const hidden = reference.operation === undefined ? reference.hidden : undefined;
    const definitionSteps = reference.operation === undefined ? reference.definitionSteps : undefined;
    const definitionOperand = definitionSteps !== undefined &&
      (preparePath === "arithmetic" || preparePath === "bound" || preparePath === "predicate" || preparePath === "interpolation");
    const readMember = (atom: Struct, key: string, privateMember: boolean): FieldValue => {
      const value = atom.definitions?.get(key);
      const member = privateMember ? "hidden member" : "definition";
      if (value === undefined || atom.hiddenConstraints?.has(key) === true) {
        if (!privateMember) {
          return reject("reference", `Unknown CUE definition ${key}`, destination, [span]);
        }

        if (!this.requireConcrete) return unavailable(`CUE hidden member ${memberName(key)} has no regular declaration`);

        return { presence: "regular", value: { branches: [], sources: [span] } };
      }

      if (liveNestedDefinitions.has(value)) {
        return reject("unsupported", `A deferred CUE ${member} alias needs a source without live computations`, destination, [span]);
      }

      return { presence: "regular", value };
    };
    const member = (atom: Struct, key: string, index: number) => {
      if (hidden?.index === index) return readMember(atom, hidden.key, true);

      if (definitionSteps?.includes(index) === true) return readMember(atom, key, false);

      return atom.fields.get(key);
    };
    const target = member(owner.atom, name, 0);
    const deferredProjection = preparePath === "reduction" || preparePath === "listTransform" || preparePath === "marshal";
    const pendingProjection = this.finalValidation && deferredProjection;
    const pendingProjectionSource = (path: Path, parent: StructFrame, computed = false): Source => ({
      value: choice({ kind: "scalar", type: "any", sources: [span] }),
      path,
      parent,
      mayBeAbsent: true,
      ...(computed ? { computedMarshalSource: true } : {}),
    });
    if (!available(target)) {
      if (pendingProjection) return pendingProjectionSource(sourcePath, owner);

      return unavailable(`CUE field ${name} has no supplied value`);
    }

    const selectors = reference.selectors ?? [];
    let pendingFinal = false;
    let projectionBeforeData: string | undefined;
    let computedMarshalSource = false;
    const recordPending = () => {
      pendingFinal = true;
    };
    const read = (receiver: StructFrame, key: string, field: FieldValue, next?: string | number): Choice => {
      if (next !== undefined && (this.requireConcrete || this.inspectNamedConstraints) &&
        field.references?.some((ref) => ref.operation === "jsonDecode") === true) {
        if (this.requireConcrete && field.value.branches.some((atom) => atom.kind === "scalar" && atom.type === "any")) {
          return reject("unsupported", "A compiled CUE selector needs a known decoded JSON shape", destination, [span]);
        }

        if (this.inspectNamedConstraints) projectionBeforeData = "decoded JSON";
      }

      if (next !== undefined && this.inspectNamedConstraints &&
        field.references?.some((ref) => ref.operation === "listSlice") === true) {
        projectionBeforeData = "sliced list";
      }

      if (
        this.finalValidation &&
        typeof next === "number" &&
        field.references?.some((ref) => ref.operation === "listValidator" && ref.plan.operator === "Contains") === true &&
        !field.references.some((ref) => ref.operation === "stringList") &&
        field.value.branches.every((atom) => atom.kind !== "list" || atom.lengthBounds?.withoutShape === true)
      ) {
        const resolved = this.field(receiver, key, field);
        if (this.pendingFinalFields?.has(resolved) === true) {
          return reject("type", "A CUE list membership validator does not supply an indexable list", destination, [span]);
        }

        if (resolved.value.branches.some((atom) => atom.kind === "list" && atom.lengthBounds?.withoutShape === true)) {
          return reject("unsupported", "CUE Final cannot index a list shaped only by a membership validator", destination, [span]);
        }

        return resolved.value;
      }

      if (this.requireConcrete && preparePath === "marshal" && field.references !== undefined) {
        this.budget.consume(span, field.references.length);
        computedMarshalSource ||= field.references.some((reference) =>
          reference.operation !== "jsonMarshal" && reference.operation !== "interpolation",
        );
      }

      const readsPending = next === undefined && (preparePath === "alias" || deferredProjection);
      return this.referencedValue(receiver, key, field, bound, readsPending ? recordPending : undefined);
    };

    const project = (source: Source, start: number, projecting = false): Source => {
      let { value, path, parent, mayBeAbsent } = source;
      for (let index = start; index < selectors.length; index++) {
        const key = present(selectors[index]);
        if (!this.requireConcrete) value = this.activateGuards(value);

        if (definitionSteps !== undefined && value.branches.length > 1) {
          const surviving = value.branches.filter((branch) => viable(branch, this.budget, path.length, this.viability));
          if (surviving.length !== value.branches.length) {
            value = replaceBranches(value, surviving, new Map(surviving.map((branch) => [branch, branch])), this.budget);
          }
        }

        const choices = this.requireConcrete
          ? value.branches
          : presentOperandBranches(value, (units) => {
              this.budget.consume(span, units);
            });
        const atom = choices[0];
        if (!atom) break;

        this.budget.consume(span);
        if (path.length >= limits.depth) {
          return reject("limit", "A deferred CUE selector exceeds the nesting limit", destination, [span]);
        }

        if (choices.length > 1) {
          if (this.finalValidation && (definitionOperand || preparePath === "fieldChoice")) {
            return unavailable("A CUE definition operand needs a resolved receiver");
          }

          if (
            !this.requireConcrete ||
            !this.identifiesAlternatives(choices, span)
          ) {
            return reject("unsupported", "A deferred CUE selector needs an unambiguous receiver", destination, [span]);
          }

          // Collect the possible leaf constraints for preparation without choosing an arm.
          // An absent leaf must prevent folding a live read to a constant.
          const branches = new Set<Atom>();
          let sources = value.sources;
          let missing = mayBeAbsent;
          for (const option of choices) {
            this.budget.consume(span);
            const selected = project({ value: choice(option), path, parent, mayBeAbsent }, index, true);
            this.budget.consume(span, selected.value.branches.length);
            sources = joinSources(sources, selected.value.sources);
            missing ||= selected.mayBeAbsent || selected.value.branches.length === 0;
            for (const leaf of selected.value.branches) branches.add(leaf);
            if (branches.size > limits.alternatives) {
              return reject("limit", "Too many deferred CUE selector alternatives", destination, sources);
            }
          }

          return {
            value: { branches: [...branches], sources },
            path: [...path, ...selectors.slice(index)],
            parent,
            mayBeAbsent: missing,
            projected: true,
            ...(computedMarshalSource ? { computedMarshalSource: true } : {}),
          };
        }

        if (deferredProjection && atom.kind === "scalar" && atom.type === "any") {
          return pendingProjectionSource([...path, ...selectors.slice(index)], parent, computedMarshalSource);
        }

        if (atom.kind === "struct" && typeof key === "string") {
          parent = this.frame(atom, path, parent);
          let field = member(atom, key, index + 1);
          if (field === undefined) {
            if ((preparePath === "bound" || preparePath === "membership") && this.finalValidation) {
              const pattern = labelConstraint(key, atom.pattern, atom.labelRules, this.budget, path.length);
              const closed = !permitsLabel(atom, key, this.budget) ||
                (pattern === undefined && !atom.hasEllipsis && (preparePath === "bound" || atom.closed));
              if (closed) {
                return { value: { branches: [], sources: [span] }, path: [...path, key], parent, mayBeAbsent: true };
              }
            }

            if (prepareSelector || projecting) field = this.patternSource(atom, key, path.length, span);
          }

          if (field === undefined && (projectionBeforeData !== undefined || pendingProjection)) {
            // Data-only structs enter through top without closure flags. In a definition
            // the receiver still inherits closure when it has no open field constraints.
            const dataClosed = pendingProjection && atom.authoredFieldOrder === true && !atom.hasEllipsis &&
              atom.pattern === undefined && atom.labelRules === undefined && this.copyUsesRecursiveClosure(parent, span);
            if (dataClosed || !permitsLabel(atom, key, this.budget)) {
              const message = projectionBeforeData !== undefined
                ? `A named CUE schema selects a missing ${projectionBeforeData} field before unification`
                : "A CUE computation selects a prohibited field";
              return reject("type", message, destination, [span]);
            }
          }

          if (this.finalValidation && atom.generatedStruct === true && field === undefined && !permitsLabel(atom, key, this.budget)) {
            return reject("type", "CUE selects a missing field of a closed generated struct", destination, [span]);
          }

          if (!available(field)) {
            if (pendingProjection) return pendingProjectionSource([...path, key], parent);

            if (this.finalValidation && atom.generatedStruct === true) {
              throw new UnresolvedFinalSource({
                code: "incomplete",
                message: "CUE JSON final validation has no generated field to select",
                path: diagnosticPath(destination),
                sources: [span],
              });
            }

            return unavailable(`CUE field ${key} has no supplied value`);
          }

          mayBeAbsent ||= field.presence === "optional";
          value = read(parent, key, field, selectors[index + 1]);
        } else if (atom.kind === "list" && typeof key === "number") {
          const [minimum, maximum] = listLengthRange(atom);
          const item = atom.prefix[key] ?? (acceptShape && key < maximum ? atom.rest : undefined);
          if (item === undefined && this.finalValidation && atom.generatedList === true && key >= maximum) {
            return reject("type", "CUE selects an out-of-range element of a generated list", destination, [span]);
          }

          if (item === undefined && projectionBeforeData !== undefined && (key < 0 || key >= maximum)) {
            return reject("type", `A named CUE schema selects a missing ${projectionBeforeData} index before unification`, destination, [span]);
          }

          if (item === undefined && (prepareSelector || projecting || preparePath === "bound" || preparePath === "membership") && key >= maximum) {
            return { value: { branches: [], sources: [span] }, path: [...path, key], parent, mayBeAbsent: true };
          }

          if (!item) {
            if (pendingProjection) {
              if (key >= maximum) return reject("type", "A CUE computation selects an out-of-range index", destination, [span]);

              return pendingProjectionSource([...path, key], parent);
            }

            return unavailable("A deferred CUE index needs a supplied element");
          }

          mayBeAbsent ||= key >= minimum;
          value = item;
        } else {
          return reject(
            projecting ? "unsupported" : "type",
            "A deferred CUE selector cannot read this receiver",
            destination,
            [span],
          );
        }

        path = [...path, key];
      }

      // Different tagged receivers may project structurally different length sources.
      // Within each receiver, the selected leaf must still be independently unambiguous.
      if (projecting && preparePath === "length") this.checkLengthAlternatives(value, destination, span);

      if (projecting && preparePath === "indexReceiver") {
        this.checkIndexedReceivers(value, destination, span);
      }

      if (this.requireConcrete && definitionOperand) {
        const concrete = builtinOperand(value, this.budget, span, true);
        if (mayBeAbsent || concrete?.kind !== "scalar" || concrete.literal === undefined || concrete.labelTerms !== undefined) {
          return reject("unsupported", "A compiled CUE expression needs a concrete scalar definition", destination, [span]);
        }

        value = choice(concrete);
      }

      return {
        value,
        path,
        parent,
        mayBeAbsent,
        ...(pendingFinal ? { pendingFinal: true } : {}),
        ...(computedMarshalSource ? { computedMarshalSource: true } : {}),
      };
    };

    return project(
      {
        value: read(owner, name, target, selectors[0]),
        path: sourcePath,
        parent: owner,
        mayBeAbsent: target.presence === "optional",
      },
      0,
    );
  }

  private patternSource(atom: Struct, key: string, depth: number, span: Span): FieldValue {
    const value =
      labelConstraint(key, atom.pattern, atom.labelRules, this.budget, depth + 1) ??
      (atom.closed ? { branches: [], sources: [span] } : choice({ kind: "scalar", type: "any", sources: [span] }));

    return { presence: "optional", value };
  }

  private referencedValue(
    owner: StructFrame,
    name: string,
    field: FieldValue,
    bound: BoundReference | undefined,
    onPending?: () => void,
  ): Choice {
    // The default selected the receiver's field set. A reference still reads
    // the original selector constraint and lets the consuming operation use its default.
    if (field.defaultedGuard !== undefined) return field.defaultedGuard;

    // A bound can read a supplied literal before testing the source field's
    // own constraints. During Final, only do so to break an active bound cycle.
    // Otherwise resolve the source first so pending computations remain visible.
    const raw = field.value;
    if (
      bound !== undefined &&
      (!this.finalValidation ||
        (owner.active.has(name) && field.references?.every(isBoundReference) === true))
    ) {
      this.budget.consume(bound.span, raw.branches.length);
      const first = raw.branches[0];
      const ordered = this.requireConcrete
        ? raw.branches.every((atom) => boundType(atom) !== undefined)
        : raw.branches.length === 1 &&
          first?.kind === "scalar" &&
          (isNumeric(first.literal) || typeof first.literal === "string" || first.literal instanceof CueBytes);
      if (ordered) return raw;
    }

    const resolved = this.field(owner, name, field);
    if (this.pendingFinalFields?.has(resolved) === true) {
      if (onPending) {
        onPending();
        return resolved.value;
      }

      throw new UnresolvedFinalSource({
        code: "incomplete",
        message: "CUE final validation needs a resolved computation before reading its result",
        path: diagnosticPath([...owner.path, name]),
        sources: resolved.value.sources,
      });
    }

    return resolved.value;
  }
}

/** Check a reusable nested definition without committing its defaults to later uses. */
export function inspectNestedDefinition(value: Choice, budget: Budget): { value: Choice; captures: boolean } {
  try {
    new DeferredFields(true, false, budget).resolve(value, []);
    const defaults = new DeferredFields(false, false, budget, false, true).resolve(value, []);

    return {
      value: defaults.branches.some((branch) => viable(branch, budget)) ? value : { branches: [], sources: value.sources },
      captures: false,
    };
  } catch (error) {
    if (!(error instanceof MissingLexicalSource)) throw error;

    return { value, captures: true };
  }
}

export function validateCapturedDefinitions(
  atom: Struct,
  input: unknown,
  parent: CaptureFrame | undefined,
  path: Path,
  budget: Budget,
): Diagnostic | undefined {
  return new DeferredFields(false, false, budget).validateCaptures(atom, input, parent, path);
}

// A projection prepares the entry and each reachable recursive body under one budget.
export function prepareDeferred(): (value: Choice) => Choice {
  const resolver = new DeferredFields(true);
  const prepared = new WeakMap<Choice, Choice>();

  return (value) => {
    const known = prepared.get(value);
    if (known !== undefined) return known;

    const result = resolver.resolve(value, []);
    prepared.set(value, result);
    return result;
  };
}

export function resolveCloseFields(atom: Struct, budget: Budget): Struct {
  return new DeferredFields(false, false, budget).readForClose(atom);
}

export function resolveCompiledProjection(
  reference: ComprehensionReference | AliasReference | ScalarChoiceReference,
  context: CaptureFrame,
  reader: DataReader,
  budget: Budget,
  subject?: Choice,
): Choice {
  return new DeferredFields(false, false, budget).resolveSuppliedProjection(reference, context, reader, subject);
}

export function resolveDeferred(value: Choice, budget?: Budget): Choice {
  return new DeferredFields(false, false, budget).resolve(value, []);
}


export function inspectFinalDeferred(value: Choice, budget: Budget, named: boolean): {
  value: Choice;
  allRootArmsPending: boolean;
} {
  return new DeferredFields(false, true, budget, false).inspectFinal(value, named);
}

export function resolveFinalDeferred(value: Choice, budget: Budget, requireFields = true): Choice {
  return new DeferredFields(false, true, budget, requireFields).resolve(value, []);
}
