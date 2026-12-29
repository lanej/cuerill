import { compareByteInput, CueBytes, isByteInput } from "./bytes.js";
// See NOTICE for attribution.
import { authoredNumber, chargeArithmetic, exactNumber, roundTrip } from "./arithmetic.js";
import { compareNumeric, sameScalar } from "./numeric.js";
import { arithmeticIndexKey, arithmeticOperand, arithmeticResult, arithmeticSource, integerArithmeticCount, runArithmetic, scalarArithmeticOperand } from "./arithmetic-plan.js";
import type { ArithmeticStep } from "./arithmetic-plan.js";
import { CueError, fail, limits, wellFormed, present } from "./ast.js";
import type { Diagnostic, Path, Scalar, Span } from "./ast.js";
import { interpolateArithmetic, interpolationScalar, literalInterpolation, renderInterpolation } from "./interpolation.js";
import { matchOperator, scalarSource } from "./comparison.js";
import { concreteOperand } from "./concrete.js";
import { builtinOperand, utf8ByteCount } from "./builtins.js";
import { mapPredicateOperands, runPredicate } from "./predicate.js";
import type { GuardDiscriminator } from "./discriminator.js";
import { discriminator, guardDiscriminator } from "./discriminator.js";
import { labelRegexWork, labelSteps, testLabel } from "./label.js";
import type { LabelMatcher } from "./label.js";
import { satisfiesOrder, stringOrder, stringOrderWork } from "./ordering.js";
import { listLengthRange, satisfiesListLength } from "./list-length.js";
import { dataStringOrder } from "./string-list-order.js";
import { readJsonText } from "./call-argument.js";
import { arithmeticCallArgument, concreteScalarArguments, isNestedScalarCall, resolveScalarArgument, resolveScalarArguments, resolveScalarInvocation, visitScalarCallSources } from "./scalar-call.js";
import type { NestedScalarCall, ScalarArgumentReaders, ScalarCallArgument } from "./scalar-call.js";
import { joinCueList, joinStringValues, runStringValidator, visitStringList } from "./stdlib-strings.js";
import { checkListTransformOutput, transformLiveList } from "./stdlib-list.js";
import { reduceLiveNumericList } from "./stdlib-list-numeric.js";
import { regexConstraintsWork, regexWork, testRegex } from "./regex.js";
import { stringTestsWork } from "./string-tests.js";
import { dataMembership, dataUniqueness, listNeedle } from "./list-equality.js";
import { DataReader } from "./data.js";
import { marshalJsonText } from "./json-marshal.js";
import { evaluateExternal } from "./evaluate.js";
import { changesFieldName, isHiddenFieldKey, memberName } from "./field-name.js";
import { hasCapturedDefinitions, resolveCompiledProjection, resolveDeferred, validateCapturedDefinitions } from "./deferred.js";
import type { CaptureFrame } from "./deferred.js";
import { decodeJson, jsonDocumentValue } from "./json-document.js";
import { validFinal } from "./final-validation.js";
import { matchesList } from "./list-match.js";
import {
  acceptsScalar,
  regexBound,
  Budget,
  invalidDefinition,
  missingHiddenRequirement,
  isBoundReference,
  isComputationReference,
  isNumber,
  joinSources,
  meet,
  recursiveBody,
  stringBoundsWork,
} from "./value.js";
import type {
  AliasReference,
  ComputationReference,
  Atom,
  BoundReference,
  Choice,
  Constraint,
  LengthReference,
  ListTransformReference,
  OperandReference,
  PathReference,
  ScalarChoiceReference,
  IndexKey,
  RecursiveDefinition,
  Struct,
} from "./value.js";

interface Fuel {
  remaining: number;
  text: number;
  tryingAlternatives: boolean;
  needsNormalization?: true;
  scanLexicalInputs?: true;
  normalizationWork?: number;
  scope?: LexicalFrame | undefined;
  label?: LabelFrame | undefined;
}

interface LabelFrame {
  readonly bindings: ReadonlySet<symbol>;
  readonly key: string;
  readonly parent: LabelFrame | undefined;
}

interface LexicalFrame extends CaptureFrame {
  readonly input: Record<string, unknown>;
  readonly scopes: ReadonlySet<symbol>;
  readonly parent: LexicalFrame | undefined;
}
type Check = (input: unknown, fuel: Fuel, depth: number) => boolean;
type Explain = (input: unknown, fuel: Fuel, path: Path) => Diagnostic | undefined;
interface Compiled {
  readonly check: Check;
  readonly explain: Explain;
}

export interface Validator {
  /** Boolean shape check of a JSON-compatible data tree. */
  readonly check: (input: unknown) => boolean;
  /** Returns the first failure with an input path and CUE source spans. */
  readonly validate: (input: unknown) => { readonly ok: true } | { readonly ok: false; readonly error: Diagnostic };
}

function record(input: unknown): input is Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
}

function spend(fuel: Fuel, depth: number): boolean {
  return --fuel.remaining >= 0 && depth <= limits.depth;
}

function spendText(input: string, fuel: Fuel): boolean {
  fuel.text -= input.length;
  return input.length <= limits.string && fuel.text >= 0;
}

function string(input: string, fuel: Fuel): boolean {
  return spendText(input, fuel) && wellFormed(input);
}

// Both validation paths count each label test, including tests of an empty key.
function labelMatch(matcher: LabelMatcher, key: string, fuel: Fuel, level: number): boolean | undefined {
  const extra = labelSteps(matcher) - 1;
  fuel.remaining -= extra + labelRegexWork(matcher, key);
  fuel.text -= key.length * extra;

  return spend(fuel, level) && spendText(key, fuel) ? testLabel(matcher, key) : undefined;
}

function admitsLabel(atom: Struct, key: string, fuel: Fuel, level: number): boolean | undefined {
  for (const closure of atom.labelClosures ?? []) {
    if (!spend(fuel, level)) {
      return undefined;
    }

    if (closure.fields.has(key)) {
      continue;
    }

    let found = false;
    for (const matcher of closure.matchers) {
      const matched = labelMatch(matcher, key, fuel, level);
      if (matched === undefined) {
        return undefined;
      }

      if (matched) {
        found = true;
        break;
      }
    }
    if (!found) {
      return false;
    }
  }

  return true;
}

function withLabel<T>(fuel: Fuel, bindings: ReadonlySet<symbol>, key: string, check: () => T): T {
  const parent = fuel.label;
  fuel.label = { bindings, key, parent };
  try {
    return check();
  } finally {
    fuel.label = parent;
  }
}

function findLabel(binding: symbol, fuel: Fuel, depth: number): LabelFrame | undefined {
  let frame = fuel.label;
  while (frame && !frame.bindings.has(binding)) {
    if (!spend(fuel, depth)) return undefined;

    frame = frame.parent;
  }

  return spend(fuel, depth) ? frame : undefined;
}

function matchLabelTerms(
  constraint: Constraint,
  input: unknown,
  fuel: Fuel,
  depth: number,
): boolean {
  if (typeof input !== "string") return false;

  let compared: LabelFrame | undefined;
  for (const term of present(constraint.labelTerms)) {
    if (typeof term === "symbol") {
      const frame = findLabel(term, fuel, depth);
      if (!frame) return false;

      if (frame === compared) continue;

      fuel.remaining -= Math.ceil(Math.min(input.length, frame.key.length) / 32);
      if (fuel.remaining < 0 || input !== frame.key) return false;

      compared = frame;
      continue;
    }

    let offset = 0;
    for (const part of term) {
      if (!spend(fuel, depth)) return false;

      const text = typeof part === "string" ? part : findLabel(part, fuel, depth)?.key;
      if (text === undefined || text.length > input.length - offset) return false;

      fuel.remaining -= Math.ceil(text.length / 32);
      if (fuel.remaining < 0 || !input.startsWith(text, offset)) return false;

      offset += text.length;
    }

    if (offset !== input.length) return false;
  }

  return true;
}

type ScalarCheck = (input: unknown, fuel: Fuel, level: number, report?: (error: Diagnostic) => void) => boolean;

function matchScalar(atom: Constraint): ScalarCheck {
  if (atom.type === "any") {
    return json;
  }

  if (atom.type === "bytes") {
    const { literal, stringLower, stringUpper } = atom;
    if (literal instanceof CueBytes) {
      const expected = literal.data;
      return (input, fuel) => {
        if (!isByteInput(input) || input.length !== expected.length || !spendBytes(input, fuel)) return false;

        for (let i = 0; i < expected.length; i++) {
          if (input[i] !== expected.charCodeAt(i)) return false;
        }

        return true;
      };
    }

    if (stringLower === undefined && stringUpper === undefined) {
      return (input, fuel) => isByteInput(input) && spendBytes(input, fuel);
    }

    return (input, fuel) => {
      if (!isByteInput(input) || !spendBytes(input, fuel)) return false;

      const bytes = CueBytes.from(input);
      fuel.remaining -= stringBoundsWork(bytes.data, atom);
      return fuel.remaining >= 0 && acceptsScalar(bytes, atom);
    };
  }

  if (atom.type === "string") {
    const { literal, regex, stringTests } = atom;
    if (typeof literal === "string") {
      // Analysis already checked a concrete literal against its refinements.
      return (input, fuel) => typeof input === "string" && spendText(input, fuel) && input === literal;
    }

    if (stringTests || atom.stringLower || atom.stringUpper) {
      const jsonSchema = stringTests?.some((test) => test.kind === "jsonSchema") ?? false;
      return (input, fuel, _level, report) => {
        if (typeof input !== "string" || !string(input, fuel)) {
          return false;
        }

        fuel.remaining -=
          (stringTests ? stringTestsWork(input, stringTests) : 0) +
          regexConstraintsWork(regex, input) +
          stringBoundsWork(input, atom);
        if (fuel.remaining < 0) return false;
        if (!jsonSchema) return acceptsScalar(input, atom);

        const span = present(atom.sources[0]);
        const budget = new Budget((units) => {
          fuel.remaining -= units;
          if (fuel.remaining < 0) fail("limit", "Validation JSON schema work limit exceeded", span);
        });
        try {
          return acceptsScalar(input, atom, budget);
        } catch (error) {
          if (!(error instanceof CueError)) throw error;
          if (error.diagnostic.code === "limit") fuel.remaining = -1;

          report?.(error.diagnostic);
          return false;
        }
      };
    }

    const first = regex?.[0];
    if (regex?.length === 1 && first) {
      const checkText = first.asciiOnly ? spendText : string;
      const expression = first.expression;
      if (expression.work === undefined) {
        return (input, fuel) => typeof input === "string" && checkText(input, fuel) && testRegex(first, input);
      }

      return (input, fuel) => {
        if (typeof input !== "string" || !checkText(input, fuel)) return false;

        fuel.remaining -= regexWork(expression, input);
        return fuel.remaining >= 0 && testRegex(first, input);
      };
    }

    if (!regex) {
      return (input, fuel) => typeof input === "string" && string(input, fuel);
    }

    const checkText = regex.some((constraint) => constraint.asciiOnly) ? spendText : string;

    return (input, fuel) => {
      if (typeof input !== "string" || !checkText(input, fuel)) return false;

      fuel.remaining -= regexConstraintsWork(regex, input);
      return fuel.remaining >= 0 && acceptsScalar(input, atom);
    };
  }

  return (input) => acceptsScalar(input, atom);
}

function spendBytes(input: Uint8Array, fuel: Fuel): boolean {
  fuel.text -= input.length;
  return input.length <= limits.string && fuel.text >= 0;
}

function canonicalInputKey(key: string, fuel: Fuel): boolean {
  if (key.length > limits.string) return false;

  if (changesFieldName(key)) {
    fuel.needsNormalization = true;
    return false;
  }

  return true;
}

// A key later in this object can supply a missing field or unify with a field already checked.
function rejectRecord(input: Record<string, unknown>, fuel: Fuel): false {
  if (!fuel.needsNormalization) {
    let remaining = fuel.normalizationWork ?? limits.work;
    for (const key in input) {
      if (!Object.hasOwn(input, key)) continue;

      remaining -= 1 + Math.ceil(key.length / 32);
      if (remaining < 0 || !canonicalInputKey(key, fuel)) break;
    }
    fuel.normalizationWork = remaining;
  }

  return false;
}

function json(input: unknown, fuel: Fuel, depth: number): boolean {
  if (!spend(fuel, depth)) {
    return false;
  }

  if (input === null || typeof input === "boolean" || isNumber(input)) {
    return true;
  }

  if (typeof input === "string") {
    return string(input, fuel);
  }

  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      if (!Object.hasOwn(input, i) || !json(input[i], fuel, depth + 1)) {
        return false;
      }
    }
    return true;
  }

  if (!record(input)) {
    return isByteInput(input) && spendBytes(input, fuel);
  }

  for (const key in input) {
    if (
      Object.hasOwn(input, key) &&
      (!string(key, fuel) || !canonicalInputKey(key, fuel) || !json(input[key], fuel, depth + 1))
    ) {
      return rejectRecord(input, fuel);
    }
  }
  return true;
}

const missingFieldSource = Symbol("missing CUE field source");
const fieldWorkLimit = Symbol("CUE field work limit");
const invalidFieldIndex = Symbol("invalid CUE field index");
const unsupportedAlias = Symbol("unsupported CUE alias");

function readFieldSource(input: Record<string, unknown>, reference: PathReference, fuel: Fuel, level: number): unknown {
  const { scope, name, selectors } = reference;
  let receiver = input;
  if (scope !== undefined) {
    let frame = fuel.scope;
    while (frame && !frame.scopes.has(scope)) {
      if (!spend(fuel, level)) return fieldWorkLimit;

      frame = frame.parent;
    }
    if (!frame) return missingFieldSource;

    if (!spend(fuel, level)) return fieldWorkLimit;

    receiver = frame.input;
  }

  if (!Object.prototype.propertyIsEnumerable.call(receiver, name)) return missingFieldSource;

  const selected = receiver[name];
  return selectors === undefined ? selected : readFieldSelectors(selected, selectors, fuel, level);
}

function readFieldKey(receiver: unknown, key: string | number): unknown {
  if (typeof key === "number") {
    return Array.isArray(receiver) && Object.hasOwn(receiver, key) ? receiver[key] : missingFieldSource;
  }

  return record(receiver) && Object.prototype.propertyIsEnumerable.call(receiver, key)
    ? receiver[key]
    : missingFieldSource;
}

function readFieldSelectors(
  receiver: unknown,
  selectors: readonly (string | number)[],
  fuel: Fuel,
  level: number,
): unknown {
  let selected = receiver;
  for (const key of selectors) {
    if (!spend(fuel, level)) return fieldWorkLimit;

    selected = readFieldKey(selected, key);
    if (selected === missingFieldSource) return selected;
  }

  return selected;
}

function readIndexedAlias(
  input: Record<string, unknown>,
  reference: PathReference,
  fuel: Fuel,
  level: number,
  limit: string,
): unknown {
  const depth = level + 1;
  let selected = readFieldSource(input, reference, fuel, depth);
  for (const step of present(reference.indexPath)) {
    if (selected === missingFieldSource || selected === fieldWorkLimit) return selected;

    let key: unknown = step;
    if (typeof step === "object") {
      if ("plan" in step) {
        const budget = new Budget((units) => {
          fuel.remaining -= units;
          if (fuel.remaining < 0) fail("limit", limit, step.span);
        });
        const read = fieldOperandReader(input, fuel, level, "index", limit);
        key = arithmeticIndexKey(runArithmetic(step.plan, (source) => scalarArithmeticOperand(read(source)), budget));
      } else {
        key = step.indexPath === undefined
          ? readFieldSource(input, step, fuel, depth)
          : readIndexedAlias(input, step, fuel, level, limit);
      }
    }

    if (key === fieldWorkLimit || key === missingFieldSource) return key;

    if (typeof key !== "string" && (typeof key !== "number" || !Number.isSafeInteger(key) || key < 0)) {
      return invalidFieldIndex;
    }

    if (typeof step === "object" && typeof key === "string") {
      fuel.remaining -= Math.ceil(key.length / 32);
      if (!string(key, fuel)) return fuel.text < 0 ? fieldWorkLimit : invalidFieldIndex;
    }

    if (!spend(fuel, depth)) return fieldWorkLimit;

    selected = readFieldKey(selected, key);
  }
  return selected;
}

function withLexicalScopes(shape: Compiled, atom: Struct, scopes: ReadonlySet<symbol>): Compiled {
  return {
    check: (input, fuel, level) => {
      if (!record(input)) return false;

      const parent = fuel.scope;
      fuel.scope = { input, scopes, parent, atom, level };
      try {
        return shape.check(input, fuel, level);
      } finally {
        fuel.scope = parent;
      }
    },
    explain: (input, fuel, path) => {
      if (!record(input)) return shape.explain(input, fuel, path);

      const parent = fuel.scope;
      fuel.scope = { input, scopes, parent, atom, level: path.length };
      try {
        return shape.explain(input, fuel, path);
      } finally {
        fuel.scope = parent;
      }
    },
  };
}

// Hidden definitions may have incomplete fields of their own. Check them in the
// validated lexical context without treating their fields as input properties.
function withCapturedDefinitions(shape: Compiled, atom: Struct): Compiled {
  const span = present(atom.sources[0]);
  const verify = (input: unknown, fuel: Fuel, path: Path): Diagnostic | undefined => {
    const budget = new Budget((units) => {
      fuel.remaining -= units;
      if (fuel.remaining < 0) fail("limit", "Validation work limit exceeded", span);
    });
    try {
      return validateCapturedDefinitions(atom, input, fuel.scope, path, budget);
    } catch (error) {
      if (!(error instanceof CueError)) throw error;

      if (error.diagnostic.code === "limit") fuel.remaining = -1;

      return error.diagnostic;
    }
  };

  return {
    check: (input, fuel, level) => {
      if (!shape.check(input, fuel, level)) return false;

      if (verify(input, fuel, Array<number>(level).fill(0)) === undefined) return true;

      fuel.scanLexicalInputs = true;
      return false;
    },
    explain: (input, fuel, path) => shape.explain(input, fuel, path) ?? verify(input, fuel, path),
  };
}

function fieldOperandValue(
  input: Record<string, unknown>,
  source: OperandReference,
  fuel: Fuel,
  level: number,
  operation: string,
  limit: string,
): unknown {
  const value = source.indexPath === undefined
    ? readFieldSource(input, source, fuel, level + 1)
    : readIndexedAlias(input, source, fuel, level, limit);
  if (value === invalidFieldIndex) fail("type", "A CUE index needs a string or a nonnegative integer", source.span);

  if (value === fieldWorkLimit) fail("limit", limit, source.span);

  if (value === missingFieldSource) {
    fail("required", `Missing source field for CUE ${operation}`, source.span);
  }

  if (source.operation === "length") {
    const size = fieldLength(value, fuel, level + 1);
    if (size === fieldWorkLimit) fail("limit", limit, source.span);

    if (size === undefined) fail("type", "A CUE length source must be a string, bytes, list, or struct", source.span);

    return size;
  }

  return value;
}

function scalarFieldOperand(value: unknown, span: Span, fuel: Fuel, operation: string, limit: string): Scalar {
  if (value === null || typeof value === "boolean" || isNumber(value)) return value;

  if (isByteInput(value)) {
    if (!spendBytes(value, fuel)) fail("limit", limit, span);

    return CueBytes.from(value);
  }

  if (typeof value === "string" && string(value, fuel)) return value;

  if (fuel.text < 0) fail("limit", limit, span);

  if (operation === "arithmetic" || operation === "index") {
    fail("type", `Invalid source value for CUE ${operation}`, span);
  }

  return fail("unsupported", `A deferred CUE ${operation} needs a scalar source`, span);
}

function fieldOperandReader(
  input: Record<string, unknown>,
  fuel: Fuel,
  level: number,
  operation: string,
  limit: string,
  budget?: Budget,
): (source: OperandReference) => Scalar {
  return (source) => {
    if (source.operation === undefined && source.definitionSteps !== undefined && budget !== undefined) {
      return compiledDefinitionOperand(source, fuel, budget).literal;
    }

    return scalarFieldOperand(fieldOperandValue(input, source, fuel, level, operation, limit), source.span, fuel, operation, limit);
  };
}

function compiledDefinitionOperand(
  source: AliasReference,
  fuel: Fuel,
  budget: Budget,
): Constraint & { readonly literal: Scalar } {
  const value = readDefinitionProjection(source, fuel, budget);
  const atom = builtinOperand(value, budget, source.span, true);
  if (atom?.kind !== "scalar" || atom.literal === undefined || atom.labelTerms !== undefined) {
    return fail("incomplete", "A CUE definition operand needs a concrete scalar", source.span);
  }

  return { ...atom, literal: atom.literal };
}

function readCompiledArithmetic(
  source: OperandReference,
  read: (source: OperandReference) => Scalar,
  fuel: Fuel,
  budget: Budget,
  preserveSpelling = false,
) {
  if (source.operation === undefined && source.definitionSteps !== undefined) {
    return arithmeticOperand(compiledDefinitionOperand(source, fuel, budget));
  }

  const value = read(source);
  const spelling = preserveSpelling && typeof value === "number" ? interpolationScalar(value, source.span) : undefined;
  return scalarArithmeticOperand(value, spelling);
}

function scalarCallValue(value: Scalar): string | number | bigint | undefined {
  return typeof value === "string" || typeof value === "number" || typeof value === "bigint" ? value : undefined;
}

function compiledScalarArguments(
  read: (source: OperandReference) => Scalar,
  budget: Budget,
): ScalarArgumentReaders {
  const readers: ScalarArgumentReaders = {
    read: (source, kind) => {
      const value = read(source);
      return kind === "jsonText" ? readJsonText(value, source.span) : scalarCallValue(value);
    },
    arithmetic: (expression, kind) => {
      const result = runArithmetic(
        expression.steps, (source) => scalarArithmeticOperand(read(source)), budget,
        (call) => compiledArithmeticCall(call, budget, readers),
      );
      if (typeof result === "object" && "input" in result) return undefined;

      return arithmeticCallArgument(result, kind, expression.span);
    },
  };
  return readers;
}

function compiledScalarCall(call: NestedScalarCall, budget: Budget, readers: ScalarArgumentReaders): Scalar | undefined {
  const value = resolveScalarInvocation(call, budget, readers, false);
  return typeof value === "symbol" || isNestedScalarCall(value) ? undefined : value;
}

function compiledArithmeticCall(call: NestedScalarCall, budget: Budget, readers: ScalarArgumentReaders) {
  return scalarArithmeticOperand(compiledScalarCall(call, budget, readers));
}

type ComputationFailure = Pick<Diagnostic, "code" | "message"> & Partial<Pick<Diagnostic, "sources">>;

function runCompiledListTransform(
  { plan }: ListTransformReference,
  readList: (source: AliasReference) => unknown,
  readers: ScalarArgumentReaders,
  reader: DataReader,
  budget: Budget,
): Choice | ComputationFailure {
  const conflict = { code: "conflict", message: "Value does not match the CUE list transform" } as const;
  let result: Choice | undefined;
  for (const step of plan.steps) {
    budget.consume(step.span);
    const args = step.arguments.map((argument) => resolveScalarArgument(argument, "int", budget, readers, false));
    if (!args.every((argument): argument is number => typeof argument === "number" && Number.isSafeInteger(argument))) {
      return conflict;
    }

    let original: Atom | undefined;
    if (result !== undefined) {
      original = result.branches[0];
    } else if ("branches" in plan.source) {
      original = builtinOperand(plan.source, budget, step.span);
    } else {
      const source = readList(plan.source);
      if (!Array.isArray(source)) return { code: "type", message: "A CUE list transform needs a source list" };

      original = reader.read(source, []).branches[0];
    }

    const output = transformLiveList(step.name, original, args[0], args[1], step.span, budget);
    if (typeof output !== "object") return conflict;

    checkListTransformOutput(output, step.span, budget);
    result = output;
  }

  return result ?? conflict;
}

function checkFieldComputation(
  input: Record<string, unknown>,
  actual: unknown,
  reference: ComputationReference,
  fuel: Fuel,
  level: number,
): ComputationFailure | undefined {
  const operation =
    reference.operation === "predicate" && reference.plan.kind === "comparison" ? "comparison" : reference.operation;
  const limit = `Validation field ${operation} work limit exceeded`;
  const budget = new Budget((units) => {
    fuel.remaining -= units;
    if (fuel.remaining < 0) fail("limit", limit, reference.span);
  });
  try {
    const read = fieldOperandReader(input, fuel, level, operation, limit, budget);
    if (reference.operation === "scalarChoice") {
      const expected = readDefinitionProjection(reference, fuel, budget);
      const reader = new DataReader(budget, level + 1, (size) => {
        fuel.text -= size;
        return fuel.text >= 0;
      });
      const value = reader.read(actual, []);
      if (meet(expected, value, budget, level + 1).branches.length > 0) return undefined;

      return {
        code: "conflict",
        message: "Value does not satisfy the layered CUE field choice",
        sources: joinSources([reference.span], expected.sources),
      };
    } else if (reference.operation === "predicate") {
      let reader: DataReader | undefined;
      let readers: ScalarArgumentReaders | undefined;
      const expected = runPredicate(reference.plan, (source, structural) => {
        if (structural !== true || (source.operation === undefined && source.definitionSteps !== undefined)) return read(source);

        const value = fieldOperandValue(input, source, fuel, level, operation, limit);
        if (value === null || typeof value !== "object" || isByteInput(value)) {
          return scalarFieldOperand(value, source.span, fuel, operation, limit);
        }

        reader ??= new DataReader(budget, level + 1, (size) => {
          fuel.text -= size;
          return fuel.text >= 0;
        });
        const concrete = concreteOperand(reader.read(value, []), budget, source.span, level + 1);
        return concrete?.kind === "scalar" ? concrete.literal : concrete;
      }, budget, reference.hasScalarCalls === true ? (call) => {
        readers ??= compiledScalarArguments(read, budget);
        return compiledScalarCall(call, budget, readers);
      } : undefined, (source) => readCompiledArithmetic(source, read, fuel, budget));
      if (expected !== undefined && expected === actual) return undefined;
    } else if (reference.operation === "interpolation") {
      let readers: ScalarArgumentReaders | undefined;
      const readCall = reference.hasScalarCalls === true ? (call: NestedScalarCall) => {
        readers ??= compiledScalarArguments(read, budget);
        return compiledScalarCall(call, budget, readers);
      } : undefined;
      const expected = renderInterpolation(
        reference.plan,
        (part) => {
          if (arithmeticSource(part)) {
            const result = runArithmetic(part.steps,
              (source) => readCompiledArithmetic(source, read, fuel, budget, true),
              budget,
              readCall === undefined ? undefined : (call) => scalarArithmeticOperand(readCall(call)),
            );
            if (typeof result === "object" && "input" in result) return undefined;

            return interpolateArithmetic(result, part.span);
          }

          if (isNestedScalarCall(part)) return interpolationScalar(readCall?.(part), part.span);

          if (typeof part === "object") {
            return part.operation === undefined && part.definitionSteps !== undefined
              ? literalInterpolation(compiledDefinitionOperand(part, fuel, budget), part.span)
              : interpolationScalar(read(part), part.span);
          }

          return typeof part === "string" ? part : undefined;
        },
        reference.span,
        budget,
      );
      if (expected !== undefined && actual === expected) return undefined;
    } else if (reference.operation === "listValidator") {
      const { operand, operator } = reference.plan;
      if (operator === "Contains") {
        if (!Array.isArray(actual)) return { code: "type", message: "Expected a list" };

        let atom;
        if (arithmeticSource(operand)) {
          const result = runArithmetic(operand.steps, (source) => scalarArithmeticOperand(read(source)), budget);
          if (result !== undefined && !(typeof result === "object" && "input" in result)) {
            atom = arithmeticResult(result, operand.span);
          }
        } else {
          const member = operand.operation === "length"
            ? read(operand)
            : fieldOperandValue(input, operand, fuel, level, operation, limit);
          if (member !== undefined) {
            const reader = new DataReader(budget, level + 1, (size) => {
              fuel.text -= size;
              return fuel.text >= 0;
            });
            atom = reader.read(member, []).branches[0];
          }
        }

        if (atom !== undefined) {
          const spend = (units: number, depth: number) => {
            budget.consume(reference.span, units);
            return level + depth + 1 <= limits.depth;
          };
          const needle = listNeedle(atom, operand.span, spend);
          const membership = dataMembership(actual, [needle], spend);
          if (membership === "match") return undefined;

          if (membership === "limit") fail("limit", limit, reference.span);
        }

        return { code: "conflict", message: "List does not contain its required value" };
      }

      const count = arithmeticSource(operand)
        ? integerArithmeticCount(
            runArithmetic(operand.steps, (source) => scalarArithmeticOperand(read(source)), budget), operand.span,
          )
        : read(operand);
      if (Array.isArray(actual) && typeof count === "number" && Number.isSafeInteger(count) &&
        satisfiesListLength(operator, actual.length, count)) {
        return undefined;
      }

      return { code: "conflict", message: "List length does not satisfy its CUE bounds" };
    } else if (reference.operation === "comprehension") {
      if (fuel.scope === undefined) fail("unsupported", "Compiled CUE comprehension needs its lexical receiver", reference.span);

      const shareText = (size: number) => {
        fuel.text -= size;
        return fuel.text >= 0;
      };
      const reader = new DataReader(budget, 0, shareText);
      // Validation needs every generated regular field to be present in the supplied output.
      const data = new DataReader(budget, level + 1, shareText, true).read(actual, []);
      const expected = resolveCompiledProjection(reference, fuel.scope, reader, budget, data);
      const result = resolveDeferred(meet(expected, data, budget, level + 1), budget);
      if (validFinal(result, budget, level + 1)) return undefined;

      return {
        code: "conflict",
        message: "Value does not satisfy the generated CUE comprehension",
        sources: joinSources([reference.span], expected.sources),
      };
    } else if (reference.operation === "listTransform") {
      if (!Array.isArray(actual)) return { code: "type", message: "A CUE list transform needs a destination list" };

      const reader = new DataReader(budget, level + 1, (size) => {
        fuel.text -= size;
        return fuel.text >= 0;
      });
      const result = runCompiledListTransform(
        reference, (source) => fieldOperandValue(input, source, fuel, level, operation, limit),
        compiledScalarArguments(read, budget), reader, budget,
      );
      if (!("branches" in result)) return result;

      const provided = reader.read(actual, []);
      if (validFinal(meet(result, provided, budget, level + 1), budget, level + 1)) return undefined;

      return { code: "conflict", message: "Value does not match the CUE list transform" };
    } else if (reference.operation === "numericReduction") {
      const { span, plan } = reference;
      const reader = new DataReader(budget, level + 1, (size) => {
        fuel.text -= size;
        return fuel.text >= 0;
      });
      const readList = (source: AliasReference) => fieldOperandValue(input, source, fuel, level, operation, limit);
      let value: Choice;
      if (plan.input.operation === "listTransform") {
        const transformed = runCompiledListTransform(plan.input, readList, compiledScalarArguments(read, budget), reader, budget);
        if (!("branches" in transformed)) return transformed;

        value = transformed;
      } else {
        const inputList = readList(plan.input);
        if (!Array.isArray(inputList)) return { code: "type", message: "A CUE list reducer needs a list" };

        value = reader.read(inputList, []);
      }

      const reduced = reduceLiveNumericList(plan.name, value.branches[0], span, budget);
      if (typeof reduced === "object") {
        const atom = reduced.branches[0];
        if (atom?.kind === "scalar" && "literal" in atom) {
          if (!isNumber(atom.literal)) {
            fail("unsupported", "CUE list reduction result cannot round-trip through a JavaScript number", span);
          }

          if (atom.literal === actual) return undefined;
        }
      }

      return { code: "conflict", message: "Value does not match the CUE list reduction" };
    } else if (reference.operation === "stringJoin") {
      const { span, plan } = reference;
      const readers = compiledScalarArguments(read, budget);
      const resolve = (argument: ScalarCallArgument) =>
        resolveScalarArgument(argument, "string", budget, readers, false);
      const separator = resolve(plan.separator);
      if (typeof separator !== "string") return { code: "type", message: "CUE strings.Join needs a string separator" };

      const strings = (value: unknown) => typeof value === "string" ? value : undefined;
      const { input: operand } = plan;
      let joined: ReturnType<typeof joinCueList>;
      if (operand.kind === "field") {
        const value = fieldOperandValue(input, operand.source, fuel, level, operation, limit);
        if (!Array.isArray(value)) return { code: "type", message: "CUE strings.Join needs a list of strings" };

        joined = joinStringValues(value.length, separator, span, budget, (index) => strings(readFieldKey(value, index)));
      } else if (operand.kind === "list") {
        joined = joinStringValues(operand.items.length, separator, span, budget, (index) => strings(resolve(operand.items[index])));
      } else if (operand.kind === "fixed") {
        joined = joinCueList(builtinOperand(operand.value, budget, span), separator, span, budget);
      } else {
        const callInput = resolve(operand.plan.arguments[0]);
        const splitSeparator = operand.plan.name === "Split" ? resolve(operand.plan.arguments[1]) : "";
        if (typeof callInput !== "string" || typeof splitSeparator !== "string") {
          return { code: "type", message: "CUE string list generation needs concrete strings" };
        }

        const items: string[] = [];
        const valid = visitStringList(operand.plan.name, callInput, splitSeparator, span, budget, (item) => {
          if (typeof item !== "string") return false;

          items.push(item);
          return true;
        });
        if (valid) joined = joinStringValues(items.length, separator, span, budget, (index) => items[index]);
      }

      if (typeof joined !== "string") return { code: "type", message: "CUE strings.Join needs a list of strings" };

      if (typeof actual === "string") {
        budget.consume(span, stringOrderWork(actual, joined));
        if (actual === joined) return undefined;
      }

      return { code: "conflict", message: "Value does not match the CUE strings.Join result" };
    } else if (reference.operation === "stringList") {
      const { span, plan } = reference;
      if (!Array.isArray(actual)) return { code: "type", message: "Expected a list produced by a CUE string function" };

      const readers = compiledScalarArguments(read, budget);
      const input = resolveScalarArgument(present(plan.arguments[0]), "string", budget, readers, false);
      const separator = plan.name === "Split"
        ? resolveScalarArgument(present(plan.arguments[1]), "string", budget, readers, false)
        : "";
      if (typeof input !== "string" || typeof separator !== "string") {
        return { code: "type", message: "CUE string list generation needs concrete strings" };
      }

      let index = 0;
      const matches = visitStringList(plan.name, input, separator, span, budget, (expected) => {
        const item: unknown = readFieldKey(actual, index++);
        if (typeof item === "string" && typeof expected === "string") {
          budget.consume(span, stringOrderWork(item, expected));
        }

        return item === expected;
      });
      if (matches && index === actual.length) return undefined;

      return { code: "conflict", message: "Value does not match the list produced by the CUE string function" };
    } else if (reference.operation === "listSlice") {
      const { plan, span } = reference;
      const source = fieldOperandValue(input, plan.source, fuel, level, operation, limit);
      if (isByteInput(source)) return { code: "unsupported", message: "Live CUE slicing needs a list source" };

      if (!Array.isArray(source) || !Array.isArray(actual)) {
        return { code: "type", message: "CUE list slicing needs a source and destination list" };
      }

      const bound = (index: number | IndexKey): unknown => {
        if (typeof index === "number") return index;

        if ("plan" in index) {
          const result = runArithmetic(index.plan, (operand) => scalarArithmeticOperand(read(operand)), budget);
          if (typeof result === "object" && "float" in result && result.float) {
            fail("unsupported", "Floating-point CUE slice bounds are unsupported", index.span);
          }

          return integerArithmeticCount(result, index.span);
        }

        const value = fieldOperandValue(input, index, fuel, level, operation, limit);
        if (typeof value === "number" && Number.isFinite(value) && !Number.isInteger(value)) {
          fail("unsupported", "Floating-point CUE slice bounds are unsupported", index.span);
        }

        return value;
      };
      const start = bound(plan.start);
      const end = plan.end === undefined ? source.length : bound(plan.end);
      if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) || start < 0 || start > end || end > source.length) {
        return { code: "conflict", message: "CUE list slice bounds are out of range" };
      }

      if (actual.length !== end - start) return { code: "conflict", message: "Value does not match the CUE list slice length" };

      for (let offset = 0; offset < actual.length; offset++) {
        budget.consume(span);
        const match = matchesAliasedValue(source[start + offset], actual[offset], fuel, level + 1, false);
        if (match === fieldWorkLimit) fail("limit", limit, span);

        if (match === unsupportedAlias) {
          return { code: "unsupported", message: "Live CUE slices of struct elements need copied list closure" };
        }

        if (!match) return { code: "conflict", message: "Value does not match the CUE list slice" };
      }

      return undefined;
    } else if (reference.operation === "jsonMarshal") {
      const { plan: { operand, stream }, span } = reference;
      const value = fieldOperandValue(input, operand, fuel, level, operation, limit);
      const reader = new DataReader(budget, level + 1, (size) => {
        fuel.text -= size;
        return fuel.text >= 0;
      });
      const expected = marshalJsonText(reader.read(value, []), stream, budget, span);
      if (typeof actual === "string") {
        budget.consume(span, stringOrderWork(actual, expected));
        if (actual === expected) return undefined;
      }

      return { code: "conflict", message: "Value does not match the marshaled CUE JSON" };
    } else if (reference.operation === "jsonDecode") {
      const { plan: { argument, stream }, span } = reference;
      const text = resolveScalarArgument(argument, "jsonText", budget, compiledScalarArguments(read, budget), false);
      if (typeof text !== "string") return { code: "type", message: "CUE JSON decoding needs a string or UTF-8 bytes" };

      const decoded = decodeJson(text, stream, span, budget, (document) =>
        jsonDocumentValue(document, budget, level + 1, { required: true, closed: reference.closed === true }),
      );
      if (decoded.branches.length > 0) {
        const data = new DataReader(budget, level + 1, (size) => {
          fuel.text -= size;
          return fuel.text >= 0;
        }).read(actual, []);
        if (validFinal(meet(decoded, data, budget, level + 1), budget, level + 1)) return undefined;
      }

      return { code: "conflict", message: "Value does not unify with the decoded CUE JSON" };
    } else if (reference.operation === "scalarCall") {
      const { call, validator, arguments: operands } = reference.plan;
      if (call === undefined) fail("unsupported", "A fixed CUE string constraint must be resolved before compilation", reference.span);

      const args = resolveScalarArguments(operands, call, validator === undefined ? 0 : 1, reference.span, budget,
        compiledScalarArguments(read, budget), false,
      );
      if (!concreteScalarArguments(args)) return { code: "conflict", message: "A CUE scalar call argument is invalid" };

      if (validator !== undefined) {
        if (typeof actual === "string" && runStringValidator(validator, actual, args[0], reference.span, budget) === true) {
          return undefined;
        }

        return { code: "conflict", message: "Value does not satisfy the computed CUE string constraint" };
      }

      const expected = call.run(args, reference.span, budget);
      if (expected !== undefined && expected === actual) return undefined;
    } else {
      const result = runArithmetic(
        reference.plan,
        (source) => {
          const value = readCompiledArithmetic(source, read, fuel, budget);
          if (value !== undefined) return value;

          return fail("type", "Invalid source value for CUE arithmetic", source.span);
        },
        budget,
        (call) => compiledArithmeticCall(call, budget, compiledScalarArguments(read, budget)),
      );
      if (reference.bound !== undefined) {
        if (matchOperator(reference.bound)) {
          if (typeof result === "string" && typeof actual === "string") {
            const constraint = regexBound(reference.bound, result, reference.span, budget);
            budget.consume(reference.span, regexConstraintsWork(constraint.regex, actual));
            if (acceptsScalar(actual, constraint, budget)) return undefined;
          }

          return { code: "conflict", message: "Value does not satisfy the computed CUE regex constraint" };
        }

        if (typeof result === "string" && typeof actual === "string") {
          budget.consume(reference.span, stringOrderWork(actual, result));
          if (satisfiesOrder(reference.bound, stringOrder(actual, result))) return undefined;
        } else if (result instanceof CueBytes && isByteInput(actual)) {
          budget.consume(reference.span, actual.length);
          const bytes = CueBytes.from(actual);
          if (satisfiesOrder(reference.bound, stringOrder(bytes.data, result.data))) return undefined;
        } else if (typeof result === "object" && !(result instanceof CueBytes) && !("input" in result) && isNumber(actual)) {
          chargeArithmetic(exactNumber(actual, !Number.isInteger(actual), null), result, false, reference.span, budget);
          if (satisfiesOrder(reference.bound, compareNumeric(actual, authoredNumber(result)))) return undefined;
        }

        return { code: "conflict", message: "Value does not satisfy the computed CUE bound" };
      }

      if (typeof result === "string" && actual === result) return undefined;

      if (result instanceof CueBytes && isByteInput(actual)) {
        budget.consume(reference.span, actual.length);
        if (sameScalar(result, CueBytes.from(actual))) return undefined;
      }

      if (typeof result === "object" && !(result instanceof CueBytes) && !("input" in result) && isNumber(actual)) {
        const expected = roundTrip(result, reference.span);
        if (actual === expected && result.float === !Number.isInteger(actual)) return undefined;
      }
    }

    return { code: "conflict", message: "Value does not satisfy the computed CUE field" };
  } catch (error) {
    if (!(error instanceof CueError)) throw error;

    if (error.diagnostic.code === "limit") fuel.remaining = -1;

    return error.diagnostic;
  }
}

function fieldLength(source: unknown, fuel: Fuel, level: number): number | typeof fieldWorkLimit | undefined {
  if (typeof source === "string") {
    fuel.remaining -= 1 + source.length;
    return fuel.remaining < 0 ? fieldWorkLimit : utf8ByteCount(source);
  }

  if (isByteInput(source)) return source.length;

  if (Array.isArray(source)) return source.length;

  if (record(source)) {
    let size = 0;
    for (const key in source) {
      if (!spend(fuel, level)) return fieldWorkLimit;

      if (Object.hasOwn(source, key)) size++;
    }

    return size;
  }

  return undefined;
}

type AliasMatch = boolean | typeof fieldWorkLimit | typeof unsupportedAlias;

function matchesAliasedValue(
  source: unknown,
  actual: unknown,
  fuel: Fuel,
  depth: number,
  allowStruct: boolean,
): AliasMatch {
  if (!spend(fuel, depth)) return fieldWorkLimit;

  if (Array.isArray(source)) {
    if (!Array.isArray(actual) || source.length !== actual.length) return false;

    for (let index = 0; index < source.length; index++) {
      if (!Object.hasOwn(source, index) || !Object.hasOwn(actual, index)) return false;

      const matched = matchesAliasedValue(source[index], actual[index], fuel, depth + 1, allowStruct);
      if (matched !== true) return matched;
    }

    return true;
  }

  if (record(source)) {
    if (!allowStruct) return unsupportedAlias;

    if (!record(actual)) return false;

    // The destination shape already applies the copied constraints to any additional fields.
    for (const key in source) {
      fuel.remaining -= 1 + Math.ceil(key.length / 32);
      if (fuel.remaining < 0) return fieldWorkLimit;

      if (!Object.hasOwn(source, key)) continue;

      if (!Object.prototype.propertyIsEnumerable.call(actual, key)) return false;

      const matched = matchesAliasedValue(source[key], actual[key], fuel, depth + 1, allowStruct);
      if (matched !== true) return matched;
    }

    return true;
  }

  if (isByteInput(source)) {
    if (!isByteInput(actual) || source.length !== actual.length) return false;

    fuel.remaining -= Math.ceil(source.length / 32);
    if (fuel.remaining < 0) return fieldWorkLimit;

    return compareByteInput(source, actual) === 0;
  }

  if (source !== null && typeof source === "object") return unsupportedAlias;

  if (typeof source === "string" && typeof actual === "string") {
    fuel.remaining -= Math.ceil(Math.min(source.length, actual.length) / 32);
    if (fuel.remaining < 0) return fieldWorkLimit;
  }

  return source === actual;
}

function readDefinitionProjection(reference: AliasReference | ScalarChoiceReference, fuel: Fuel, budget: Budget): Choice {
  const { span } = reference;
  if (fuel.scope === undefined) fail("unsupported", "Compiled CUE definition projection needs its lexical receiver", span);

  const reader = new DataReader(budget, 0, (size) => {
    fuel.text -= size;
    return fuel.text >= 0;
  });
  return resolveCompiledProjection(reference, fuel.scope, reader, budget);
}

function checkDefinitionProjection(
  input: unknown,
  reference: AliasReference,
  fuel: Fuel,
  level: number,
): (ComputationFailure & { readonly sources: readonly Span[] }) | undefined {
  const { span } = reference;
  const budget = new Budget((units) => {
    fuel.remaining -= units;
    if (fuel.remaining < 0) fail("limit", "Validation definition projection work limit exceeded", span);
  });
  const shareText = (size: number) => {
    fuel.text -= size;
    return fuel.text >= 0;
  };
  const expected = readDefinitionProjection(reference, fuel, budget);
  const actual = new DataReader(budget, level + 1, shareText).read(input, []);

  return meet(expected, actual, budget, level + 1).branches.length > 0
    ? undefined
    : {
        code: "conflict",
        message: "Value does not satisfy the selected CUE definition",
        sources: joinSources([span], expected.sources),
      };
}

function withFieldRules(
  shape: Compiled,
  rules: readonly {
    key: string;
    reference: AliasReference | BoundReference | LengthReference | ComputationReference;
  }[],
): Compiled {
  const checkRules = (input: Record<string, unknown>, fuel: Fuel, level: number) => {
    for (const { key, reference } of rules) {
      const limit = "Validation field constraint work limit exceeded";
      if (!spend(fuel, level + 1)) {
        return { key, reference, code: "limit", message: limit } as const;
      }

      if (!Object.prototype.propertyIsEnumerable.call(input, key)) continue;

      if (isComputationReference(reference)) {
        const failure = checkFieldComputation(input, input[key], reference, fuel, level);
        if (failure) return { key, reference, ...failure };

        continue;
      }

      let boundary: unknown;
      try {
        if (reference.operation === undefined && reference.definitionSteps !== undefined) {
          const failure = checkDefinitionProjection(input[key], reference, fuel, level);
          if (failure) return { key, reference, ...failure };

          continue;
        }

        boundary = reference.indexPath !== undefined
          ? readIndexedAlias(input, reference, fuel, level, limit)
          : readFieldSource(input, reference, fuel, level + 1);
      } catch (error) {
        if (!(error instanceof CueError)) throw error;

        if (error.diagnostic.code === "limit") fuel.remaining = -1;

        return { key, reference, code: error.diagnostic.code, message: error.diagnostic.message };
      }

      if (boundary === invalidFieldIndex) {
        return {
          key,
          reference,
          code: "type",
          message: "A CUE index needs a string or a nonnegative integer",
        } as const;
      }

      if (boundary === fieldWorkLimit) return { key, reference, code: "limit", message: limit } as const;

      if (boundary === missingFieldSource) {
        let message = "Missing source field for a CUE bound";
        if (reference.operation === undefined) {
          message = "Missing source field for a CUE alias";
        } else if (reference.operation === "length") {
          message = "Missing source field for a CUE length";
        }

        return { key, reference, code: "required", message } as const;
      }

      const actual = input[key];
      if (reference.operation === "length") {
        const size = fieldLength(boundary, fuel, level + 1);
        if (size === fieldWorkLimit) return { key, reference, code: "limit", message: limit } as const;

        if (size === undefined) {
          return {
            key,
            reference,
            code: "type",
            message: "A CUE length source must be a string, bytes, list, or struct",
          } as const;
        }

        if (actual === size) continue;

        return { key, reference, code: "conflict", message: "Value does not match the CUE source length" } as const;
      }

      if (reference.operation === undefined) {
        if (boundary !== null && typeof boundary === "object") {
          const matched = matchesAliasedValue(boundary, actual, fuel, level + 1, reference.checkStructCopy === true);
          if (matched === true) continue;

          if (matched === fieldWorkLimit) return { key, reference, code: "limit", message: limit } as const;

          if (matched === unsupportedAlias) {
            return {
              key,
              reference,
              code: "unsupported",
              message: "A compiled CUE struct alias needs a fully described source shape",
            } as const;
          }

          return { key, reference, code: "conflict", message: "Value does not match the CUE alias source" } as const;
        }

        if (typeof boundary === "string" && typeof actual === "string") {
          fuel.remaining -= Math.ceil(Math.min(boundary.length, actual.length) / 32);
          if (fuel.remaining < 0) return { key, reference, code: "limit", message: limit } as const;
        }

        if (
          (boundary === null || typeof boundary === "boolean" || typeof boundary === "string" || isNumber(boundary)) &&
          actual === boundary
        ) {
          continue;
        }

        return { key, reference, code: "conflict", message: "Value does not match the CUE alias source" } as const;
      }

      let order: number;
      if (reference.valueType === "string" && typeof actual === "string" && typeof boundary === "string") {
        fuel.remaining -= stringOrderWork(actual, boundary);
        if (fuel.remaining < 0) return { key, reference, code: "limit", message: limit } as const;

        order = stringOrder(actual, boundary);
      } else if (reference.valueType === "bytes" && isByteInput(actual) && isByteInput(boundary)) {
        fuel.remaining -= 1 + Math.ceil(Math.min(actual.length, boundary.length) / 32);
        if (fuel.remaining < 0) return { key, reference, code: "limit", message: limit } as const;

        order = compareByteInput(actual, boundary);
      } else if (reference.valueType === "number" && isNumber(actual) && isNumber(boundary)) {
        order = actual - boundary;
      } else {
        return { key, reference, code: "type", message: "Incompatible value type for a CUE bound" } as const;
      }

      if (!satisfiesOrder(reference.operation, order)) {
        return {
          key,
          reference,
          code: "conflict",
          message: "Value does not satisfy the cross-field CUE bound",
        } as const;
      }
    }

    return undefined;
  };

  return {
    check: (input, fuel, level) => {
      if (!record(input) || !shape.check(input, fuel, level)) return false;

      if (checkRules(input, fuel, level) === undefined) return true;

      // A nested field rule can read an enclosing field before its own structural check.
      fuel.scanLexicalInputs = true;
      return false;
    },
    explain: (input, fuel, path) => {
      const failure = shape.explain(input, fuel, path);
      if (failure || !record(input)) return failure;

      const rule = checkRules(input, fuel, path.length);

      return (
        rule && {
          code: rule.code,
          message: rule.message,
          path: [...path, rule.key],
          sources: "sources" in rule ? rule.sources : [rule.reference.span],
        }
      );
    },
  };
}

class Compiler {
  private readonly cache = new Map<Choice, Compiled>();
  private readonly recursion = new Map<RecursiveDefinition, Compiled>();
  private readonly recursiveBodies: (() => void)[] = [];
  private readonly liveScopes = new Set<symbol>();
  private remaining: number = limits.work;
  private readonly definitionBudget = new Budget();
  private readonly definitionViability = new WeakMap<Atom, boolean>();

  constructor(
    private readonly prepare: (value: Choice) => Choice,
    private readonly hasDefinitionCaptures: boolean,
  ) {}

  compile(value: Choice): Compiled {
    const entry = this.choice(this.prepare(value), 0);
    for (const prepare of this.recursiveBodies) prepare();
    return entry;
  }

  private choice(value: Choice, depth: number): Compiled {
    if (--this.remaining < 0 || depth > limits.depth) {
      fail("limit", "CUE compiler work limit exceeded", present(value.sources[0]));
    }

    const cached = this.cache.get(value);
    if (cached) {
      return cached;
    }

    const result = this.alternatives(value, depth);
    this.cache.set(value, result);
    return result;
  }

  private registerArithmeticScopes(plan: readonly ArithmeticStep[]): void {
    for (const step of plan) {
      if (--this.remaining < 0) fail("limit", "CUE compiler work limit exceeded", step.span);

      if (step.kind === "read") this.registerReferenceScopes(step.reference);

      if (step.kind === "call") {
        this.registerScalarCallScopes(step.call.arguments, step.span);
      }
    }
  }

  private registerListTransformScopes({ plan }: ListTransformReference): void {
    if (!("branches" in plan.source)) this.registerReferenceScopes(plan.source);

    for (const step of plan.steps) {
      if (--this.remaining < 0) fail("limit", "CUE compiler work limit exceeded", step.span);

      this.registerScalarCallScopes(step.arguments, step.span);
    }
  }

  private registerScalarCallScopes(args: readonly ScalarCallArgument[], span: Span): void {
    visitScalarCallSources(args, () => {
      if (--this.remaining < 0) fail("limit", "CUE compiler work limit exceeded", span);
    }, (source) => {
      this.registerReferenceScopes(source);
    }, (steps) => {
      this.registerArithmeticScopes(steps);
    });
  }

  private registerReferenceScopes(reference: PathReference): void {
    this.remaining -= reference.selectors?.length ?? 0;
    if (this.remaining < 0) fail("limit", "CUE compiler work limit exceeded", reference.span);

    if (reference.scope !== undefined) this.liveScopes.add(reference.scope);

    for (const step of reference.indexPath ?? []) {
      if (--this.remaining < 0) fail("limit", "CUE compiler work limit exceeded", reference.span);

      if (typeof step !== "object") continue;

      if ("plan" in step) this.registerArithmeticScopes(step.plan);
      else this.registerReferenceScopes(step);
    }
  }

  private alternatives(value: Choice, depth: number): Compiled {
    const first = value.branches[0];
    if (!first) {
      return {
        check: () => false,
        explain: (_input, _fuel, path) => ({
          code: "conflict",
          message: "Incompatible CUE constraints",
          path,
          sources: value.sources,
        }),
      };
    }

    if (value.branches.length === 1) {
      return this.atom(first, depth);
    }

    const alternatives = value.branches.map((atom) => this.atom(atom, depth));
    const spendProof = (units = 1) => {
      this.remaining -= units;
      if (this.remaining < 0) fail("limit", "CUE compiler work limit exceeded", present(value.sources[0]));
    };
    const tagged = discriminator(value.branches, spendProof);
    if (tagged !== undefined) {
      const { key, tags } = tagged;
      const dispatch = new Map<unknown, Compiled>();
      let maxTagLength = 0;
      for (const [tag, index] of tags) {
        if (typeof tag === "string") maxTagLength = Math.max(maxTagLength, tag.length);

        dispatch.set(tag, present(alternatives[index]));
      }
      const select = (input: unknown) => {
        if (!record(input) || !Object.hasOwn(input, key)) return undefined;

        const tag = input[key];
        return typeof tag === "string" && tag.length > maxTagLength ? undefined : dispatch.get(tag);
      };

      return {
        check: (input, fuel, level) => {
          const branch = select(input);
          return branch ? branch.check(input, fuel, level) : record(input) && rejectRecord(input, fuel);
        },
        explain: (input, fuel, path) => {
          const branch = select(input);
          if (branch) {
            return branch.explain(input, fuel, path);
          }

          return {
            code: "type",
            message: "Missing or unknown disjunction tag",
            path: [...path, key],
            sources: value.sources,
          };
        },
      };
    }

    const guarded = guardDiscriminator(value.branches, spendProof);
    if (guarded !== undefined) return this.guardAlternatives(guarded, alternatives, value.sources);

    return {
      check: (input, fuel, level) => {
        if (!spend(fuel, level)) {
          return false;
        }

        const outer = fuel.tryingAlternatives;
        fuel.tryingAlternatives = true;
        try {
          return alternatives.some((member) => member.check(input, fuel, level));
        } finally {
          fuel.tryingAlternatives = outer;
        }
      },
      explain: (input, fuel, path) => {
        if (!spend(fuel, path.length)) {
          return { code: "limit", message: "Validation work limit exceeded", path, sources: value.sources };
        }

        let best: Diagnostic | undefined;
        for (const member of alternatives) {
          const error = member.explain(input, fuel, path);
          if (!error || error.code === "limit") {
            return error;
          }

          if (!best || error.path.length > best.path.length) {
            best = error;
          }
        }
        return best;
      },
    };
  }

  private guardAlternatives(
    { keys, root, maxTagLengths }: GuardDiscriminator,
    members: readonly Compiled[],
    sources: Choice["sources"],
  ): Compiled {
    const select = (input: unknown, fuel: Fuel, level: number) => {
      if (!record(input)) return present(keys[0]);

      let node = root;
      for (const [position, key] of keys.entries()) {
        if (!spend(fuel, level)) return fieldWorkLimit;

        if (!Object.hasOwn(input, key)) return key;

        const tag = input[key];
        if (typeof tag === "string" && tag.length > (maxTagLengths[position] ?? 0)) return key;

        const next = node.branches.get(tag);
        if (next === undefined) return key;

        node = next;
      }

      return present(members[present(node.index)]);
    };

    return {
      check: (input, fuel, level) => {
        const branch = select(input, fuel, level);

        return typeof branch === "object" ? branch.check(input, fuel, level) : record(input) && rejectRecord(input, fuel);
      },
      explain: (input, fuel, path) => {
        const branch = select(input, fuel, path.length);
        if (typeof branch === "object") return branch.explain(input, fuel, path);

        if (branch === fieldWorkLimit) {
          return { code: "limit", message: "Validation work limit exceeded", path, sources };
        }

        return { code: "type", message: "Missing or unknown conditional guard value", path: [...path, branch], sources };
      },
    };
  }

  private atom(atom: Atom, depth: number): Compiled {
    const failure = (
      path: Path,
      code: Diagnostic["code"] = "type",
      message = "Value does not satisfy the CUE constraint",
    ): Diagnostic => ({ code, message, path, sources: atom.sources });
    switch (atom.kind) {
      case "recursive": {
        const cached = this.recursion.get(atom.definition);
        if (cached !== undefined) return cached;

        const slot: { body?: Compiled } = {};
        const recursive: Compiled = {
          check: (input, fuel, level) => present(slot.body).check(input, fuel, level),
          explain: (input, fuel, path) => present(slot.body).explain(input, fuel, path),
        };
        this.recursion.set(atom.definition, recursive);
        // Compile each body once without nesting compiler calls along recursive edges.
        this.recursiveBodies.push(() => {
          slot.body = this.choice(this.prepare(recursiveBody(atom)), 0);
        });
        return recursive;
      }
      case "scalar": {
        const scalar = matchScalar(atom);
        const terms = atom.labelTerms;
        const matches: ScalarCheck =
          terms === undefined
            ? scalar
            : (input, fuel, level, report) => scalar(input, fuel, level, report) && matchLabelTerms(atom, input, fuel, level);

        return {
          check: (input, fuel, level) => spend(fuel, level) && matches(input, fuel, level),
          explain: (input, fuel, path) => {
            if (!spend(fuel, path.length)) {
              return failure(path, "limit", "Validation work limit exceeded");
            }

            let diagnostic: Diagnostic | undefined;
            const ok = matches(input, fuel, path.length, (error) => {
              diagnostic = error;
            });
            if (ok) return undefined;
            if (diagnostic !== undefined) return { ...diagnostic, path: [...path, ...diagnostic.path] };

            return fuel.remaining < 0 ? failure(path, "limit", "Validation work limit exceeded") : failure(path);
          },
        };
      }
      case "list": {
        const [minimum, maximum] = listLengthRange(atom);
        const prefix = atom.prefix.map((item) => this.choice(item, depth + 1));
        const rest = atom.rest && this.choice(atom.rest, depth + 1);
        const list = (input: unknown): input is unknown[] =>
          Array.isArray(input) && input.length >= minimum && input.length <= maximum;

        const uniqueness = (input: readonly unknown[], fuel: Fuel, level: number) =>
          dataUniqueness(input, (units, depth) => {
            fuel.remaining -= units;
            return fuel.remaining >= 0 && level + depth + 1 <= limits.depth;
          });

        const needles = atom.contains;
        const membership =
          needles === undefined
            ? undefined
            : (input: readonly unknown[], fuel: Fuel, level: number) =>
                dataMembership(input, needles, (units, depth) => {
                  fuel.remaining -= units;
                  return fuel.remaining >= 0 && level + depth + 1 <= limits.depth;
                });

        const requirements = atom.matches;
        const matching =
          requirements === undefined
            ? undefined
            : (input: readonly unknown[], fuel: Fuel, level: number) => {
                const span = present(atom.sources[0]);
                const budget = new Budget((units) => {
                  fuel.remaining -= units;
                  if (fuel.remaining < 0) fail("limit", "Validation list matching work limit exceeded", span);
                });
                try {
                  const data = new DataReader(budget, level).read(input, []);
                  const items = present(data.branches[0]);

                  if (
                    items.kind !== "list" ||
                    requirements.some((rule) => !matchesList(items.prefix, rule, budget, span, level))
                  ) {
                    return {
                      code: "conflict",
                      message: "List does not have the required number of schema matches",
                    } as const;
                  }

                  return undefined;
                } catch (error) {
                  if (error instanceof CueError) {
                    if (error.diagnostic.code === "limit") fuel.remaining = -1;

                    return error.diagnostic;
                  }

                  throw error;
                }
              };

        const order = (input: readonly unknown[], fuel: Fuel) =>
          dataStringOrder(input, (units) => {
            fuel.remaining -= units;
            return fuel.remaining >= 0;
          });

        return {
          check: (input, fuel, level) => {
            if (!spend(fuel, level) || !list(input)) {
              return false;
            }

            for (let i = 0; i < input.length; i++) {
              const child = prefix[i] ?? rest;
              if (!child || !Object.hasOwn(input, i) || !child.check(input[i], fuel, level + 1)) {
                return false;
              }
            }

            return (
              (membership === undefined || membership(input, fuel, level) === "match") &&
              matching?.(input, fuel, level) === undefined &&
              (atom.sortedStrings !== true || order(input, fuel).kind === "sorted") &&
              (atom.uniqueItems !== true || uniqueness(input, fuel, level).kind === "unique")
            );
          },
          explain: (input, fuel, path) => {
            if (!spend(fuel, path.length)) {
              return failure(path, "limit", "Validation work limit exceeded");
            }

            if (!list(input)) {
              return failure(path, "type", "Expected a list with the declared length");
            }

            for (let i = 0; i < input.length; i++) {
              const at = [...path, i];
              if (!Object.hasOwn(input, i)) {
                return failure(at, "required", "Sparse lists are unsupported");
              }

              const error = (prefix[i] ?? rest)?.explain(input[i], fuel, at);
              if (error) {
                return error;
              }
            }
            const contains = membership?.(input, fuel, path.length) ?? "match";
            if (contains !== "match") {
              return contains === "limit"
                ? failure(path, "limit", "Validation membership work limit exceeded")
                : failure(path, "conflict", "List does not contain every required value");
            }

            const matchFailure = matching?.(input, fuel, path.length);
            if (matchFailure !== undefined) return failure(path, matchFailure.code, matchFailure.message);

            if (atom.sortedStrings === true) {
              const result = order(input, fuel);
              if (result.kind === "limit") {
                return failure(path, "limit", "Validation string ordering work limit exceeded");
              }

              if (result.kind === "descending") {
                return failure([...path, result.index], "conflict", "List strings must be sorted");
              }

              if (result.kind === "type" || result.kind === "incomplete") {
                return failure([...path, result.index], "type", "Expected a string in the sorted list");
              }
            }

            if (atom.uniqueItems === true) {
              const result = uniqueness(input, fuel, path.length);
              if (result.kind === "limit") return failure(path, "limit", "Validation uniqueness work limit exceeded");

              if (result.kind === "duplicate") {
                return failure([...path, result.index], "conflict", "List items must be unique");
              }

              if (result.kind === "unknown") return failure(path, "type", "Expected comparable list items");
            }

            return undefined;
          },
        };
      }
      case "struct": {
        const missing = missingHiddenRequirement(atom, this.definitionBudget);
        const invalid = missing ?? invalidDefinition(atom, this.definitionBudget, depth, this.definitionViability);
        if (invalid) {
          const [name, value] = invalid;
          const kind = isHiddenFieldKey(name) ? "hidden field" : "definition";

          return {
            check: () => false,
            explain: (_input, _fuel, path) => ({
              ...failure(
                [...path, memberName(name)],
                missing ? "required" : "conflict",
                missing ? "Required hidden member has no value" : `Incompatible CUE ${kind}`,
              ),
              sources: value.sources,
            }),
          };
        }

        const fields = new Map<string, Compiled & { readonly required: boolean }>();
        const required: string[] = [];
        const rulesByField: {
          key: string;
          reference: AliasReference | BoundReference | LengthReference | ComputationReference;
        }[] = [];
        for (const [key, field] of atom.fields) {
          const mandatory = field.presence !== "optional";
          if (mandatory) required.push(key);

          fields.set(key, { ...this.choice(field.value, depth + 1), required: mandatory });
          if (field.references === undefined) continue;

          for (const reference of field.references) {
            if (reference.operation === undefined && reference.hidden !== undefined) {
              fail("unsupported", "A compiled CUE namespace alias requires an authored source", reference.span);
            }

            if (
              reference.operation === undefined &&
              reference.copiesStruct === true &&
              reference.checkStructCopy !== true
            ) {
              fail("unsupported", "A compiled CUE struct alias needs a fully described source shape", reference.span);
            }

            if (reference.operation === "arithmetic") {
              this.registerArithmeticScopes(reference.plan);
            } else if (reference.operation === "interpolation") {
              for (const part of reference.plan) {
                if (--this.remaining < 0) fail("limit", "CUE compiler work limit exceeded", reference.span);

                if (arithmeticSource(part)) this.registerArithmeticScopes(part.steps);
                else if (isNestedScalarCall(part)) this.registerScalarCallScopes(part.arguments, part.span);
                else if (typeof part === "object") this.registerReferenceScopes(part);
              }
            } else if (reference.operation === "listValidator") {
              const { operand } = reference.plan;
              if (arithmeticSource(operand)) this.registerArithmeticScopes(operand.steps);
              else this.registerReferenceScopes(operand);
            } else if (reference.operation === "numericReduction") {
              if (reference.plan.input.operation === "listTransform") this.registerListTransformScopes(reference.plan.input);
              else this.registerReferenceScopes(reference.plan.input);
            } else if (reference.operation === "listTransform") {
              this.registerListTransformScopes(reference);
            } else if (reference.operation === "comprehension") {
              for (const step of reference.plan.steps) {
                for (const source of step.sources) this.registerReferenceScopes(source);
              }
            } else if (reference.operation === "scalarChoice") {
              for (const read of reference.reads) this.registerReferenceScopes(read);
            } else if (reference.operation === "stringJoin") {
              const { input, separator } = reference.plan;
              this.registerScalarCallScopes([separator], reference.span);
              if (input.kind === "field") this.registerReferenceScopes(input.source);
              else if (input.kind === "list") this.registerScalarCallScopes(input.items, reference.span);
              else if (input.kind === "call") this.registerScalarCallScopes(input.plan.arguments, reference.span);
            } else if (reference.operation === "scalarCall" || reference.operation === "stringList") {
              this.registerScalarCallScopes(reference.plan.arguments, reference.span);
            } else if (reference.operation === "listSlice") {
              if (reference.needsListClosure) {
                fail("unsupported", "A live CUE slice in a definition needs an explicit destination list", reference.span);
              }

              this.registerReferenceScopes(reference.plan.source);
              for (const bound of [reference.plan.start, reference.plan.end]) {
                if (typeof bound === "object") {
                  if ("plan" in bound) this.registerArithmeticScopes(bound.plan);
                  else this.registerReferenceScopes(bound);
                }
              }
            } else if (reference.operation === "jsonMarshal") {
              if (reference.needsSourceRepresentation) {
                fail("unsupported", "Compiled CUE JSON marshaling needs a source with unambiguous input order and number spelling", reference.span);
              }

              this.registerReferenceScopes(reference.plan.operand);
            } else if (reference.operation === "jsonDecode") {
              this.registerScalarCallScopes([reference.plan.argument], reference.span);
            } else if (reference.operation === "predicate") {
              mapPredicateOperands(
                reference.plan,
                (operand) => {
                  if (arithmeticSource(operand)) {
                    this.registerArithmeticScopes(operand.steps);
                  } else if (scalarSource(operand)) {
                    this.registerReferenceScopes(operand);
                  } else if (isNestedScalarCall(operand)) {
                    this.registerScalarCallScopes(operand.arguments, operand.span);
                  }

                  return operand;
                },
                (span, units) => {
                  this.remaining -= units;
                  if (this.remaining < 0) fail("limit", "CUE compiler work limit exceeded", span);
                },
              );
            } else if (isBoundReference(reference) && reference.valueType === undefined) {
              fail("unsupported", "A compiled CUE bound needs an ordered source field", reference.span);
            } else {
              this.registerReferenceScopes(reference);
            }

            if (--this.remaining < 0) fail("limit", "CUE compiler work limit exceeded", reference.span);

            rulesByField.push({ key, reference });
          }
        }

        const pattern = atom.pattern && this.choice(atom.pattern, depth + 1);
        const hasRawKeys = [...fields.keys()].some(changesFieldName);
        const rules = atom.labelRules?.map(({ matcher, bindings, value }) => ({
          matcher,
          bindings,
          shape: this.choice(value, depth + 1),
        }));
        const shape: Compiled = {
          check: (input, fuel, level) => {
            if (!spend(fuel, level) || !record(input)) {
              return false;
            }

            // A missing required field must leave the child budget available to the next branch.
            if (fuel.tryingAlternatives) {
              for (const key of required) {
                if (!Object.prototype.propertyIsEnumerable.call(input, key)) {
                  return rejectRecord(input, fuel);
                }
              }
            }

            let missing = required.length;
            for (const key in input) {
              if (!Object.hasOwn(input, key)) {
                continue;
              }

              const named = fields.get(key);
              if ((!named || hasRawKeys) && !canonicalInputKey(key, fuel)) return rejectRecord(input, fuel);

              if (named?.required === true) {
                missing--;
              }

              const field = named ?? pattern;
              if (!named && !string(key, fuel)) {
                return rejectRecord(input, fuel);
              }

              if (!named && rules) {
                if (admitsLabel(atom, key, fuel, level + 1) !== true) {
                  return rejectRecord(input, fuel);
                }

                const value = input[key];
                let constrained = pattern !== undefined;
                for (const { matcher, bindings, shape } of rules) {
                  const matched = labelMatch(matcher, key, fuel, level + 1);
                  if (matched === undefined) return rejectRecord(input, fuel);

                  if (matched) {
                    const accepted =
                      bindings === undefined
                        ? shape.check(value, fuel, level + 1)
                        : withLabel(fuel, bindings, key, () => shape.check(value, fuel, level + 1));
                    if (!accepted) return rejectRecord(input, fuel);

                    constrained = true;
                  }
                }
                if (field ? !field.check(value, fuel, level + 1) : !constrained && !json(value, fuel, level + 1)) {
                  return rejectRecord(input, fuel);
                }

                continue;
              }

              if (
                field ? !field.check(input[key], fuel, level + 1) : atom.closed || !json(input[key], fuel, level + 1)
              ) {
                return rejectRecord(input, fuel);
              }
            }
            return missing === 0 || rejectRecord(input, fuel);
          },
          explain: (input, fuel, path) => {
            if (!spend(fuel, path.length)) {
              return failure(path, "limit", "Validation work limit exceeded");
            }

            if (!record(input)) {
              return failure(path, "type", "Expected a JSON object");
            }

            for (const key of required) {
              if (!Object.prototype.propertyIsEnumerable.call(input, key)) {
                return {
                  code: "required",
                  message: "Missing required field",
                  path: [...path, key],
                  sources: present(atom.fields.get(key)).value.sources,
                };
              }
            }
            for (const key of Object.keys(input)) {
              const at = [...path, key];
              const named = fields.get(key);
              const field = named ?? pattern;
              if (!named && !string(key, fuel)) {
                return failure(at, "field", "Unsupported field name");
              }

              if (!named && rules) {
                const permitted = admitsLabel(atom, key, fuel, at.length);
                if (permitted === undefined) {
                  return failure(at, "limit", "Validation work limit exceeded");
                }

                if (!permitted) {
                  return failure(at, "field", "Field is outside the closed struct");
                }

                const value = input[key];
                let constrained = pattern !== undefined;
                for (const { matcher, bindings, shape } of rules) {
                  const matched = labelMatch(matcher, key, fuel, at.length);
                  if (matched === undefined) {
                    return failure(at, "limit", "Validation work limit exceeded");
                  }

                  if (matched) {
                    const error =
                      bindings === undefined
                        ? shape.explain(value, fuel, at)
                        : withLabel(fuel, bindings, key, () => shape.explain(value, fuel, at));
                    if (error) {
                      return error;
                    }

                    constrained = true;
                  }
                }
                if (field) {
                  const error = field.explain(value, fuel, at);
                  if (error) {
                    return error;
                  }
                } else if (!constrained && !json(value, fuel, at.length)) {
                  return failure(at, "type", "Expected a bounded JSON value");
                }

                continue;
              }

              if (field) {
                const error = field.explain(input[key], fuel, at);
                if (error) {
                  return error;
                }
              } else if (atom.closed) {
                return failure(at, "field", "Field is outside the closed struct");
              } else if (!json(input[key], fuel, at.length)) {
                return failure(at, "type", "Expected a bounded JSON value");
              }
            }
            return undefined;
          },
        };

        const bounded = rulesByField.length > 0 ? withFieldRules(shape, rulesByField) : shape;
        const scopes = atom.lexicalScopes;
        const scoped = scopes && (this.hasDefinitionCaptures || [...scopes].some((scope) => this.liveScopes.has(scope)))
          ? withLexicalScopes(bounded, atom, scopes)
          : bounded;

        return hasCapturedDefinitions(atom) ? withCapturedDefinitions(scoped, atom) : scoped;
      }
    }
  }
}

// Lexical rules can select fields in objects outside their own structural check.
function containsNonCanonicalKey(input: object): boolean {
  const visited = new WeakSet();
  let remaining: number = limits.work;
  function visit(value: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > limits.depth || value === null || typeof value !== "object" || visited.has(value)) {
      return false;
    }

    visited.add(value);
    if (Array.isArray(value)) {
      for (let index = 0; remaining > 0 && index < value.length; index++) {
        const child: unknown = Object.getOwnPropertyDescriptor(value, index)?.value;
        if (visit(child, depth + 1)) return true;
      }
    } else if (record(value)) {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;

        remaining -= 1 + Math.ceil(key.length / 32);
        if (remaining < 0) return false;

        if (key.length <= limits.string && changesFieldName(key)) return true;

        const child: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
        if (visit(child, depth + 1)) return true;
      }
    }

    return false;
  }

  return visit(input, 0);
}

function normalizedInput(input: unknown, fuel: Fuel): ReturnType<typeof evaluateExternal> | undefined {
  if (
    !fuel.needsNormalization &&
    !(fuel.scanLexicalInputs && input !== null && typeof input === "object" && containsNonCanonicalKey(input))
  ) {
    return undefined;
  }

  try {
    return evaluateExternal(new DataReader().read(input, []));
  } catch (error) {
    if (error instanceof CueError) return { ok: false, error: error.diagnostic };

    throw error;
  }
}

export function compile(
  value: Choice,
  prepare: (value: Choice) => Choice,
  hasDefinitionCaptures: boolean,
): Validator {
  const compiled = new Compiler(prepare, hasDefinitionCaptures).compile(value);
  const budget = (): Fuel => ({ remaining: limits.work, text: limits.source * 8, tryingAlternatives: false });
  const check = (input: unknown, fuel: Fuel) => compiled.check(input, fuel, 0) && fuel.text >= 0;
  const canonical = (input: unknown, fuel: Fuel) => check(input, fuel) && !fuel.needsNormalization;

  return {
    check(input) {
      const fuel = budget();
      if (canonical(input, fuel)) return true;

      const normalized = normalizedInput(input, fuel);
      return normalized?.ok === true && check(normalized.value, budget());
    },
    validate(input) {
      const fuel = budget();
      if (canonical(input, fuel)) return { ok: true };

      const normalized = normalizedInput(input, fuel);
      if (normalized !== undefined) {
        if (!normalized.ok) return normalized;

        if (check(normalized.value, budget())) return { ok: true };

        input = normalized.value;
      }

      return {
        ok: false,
        error: compiled.explain(input, budget(), []) ?? {
          code: "limit",
          message: "Validation work limit exceeded",
          path: [],
          sources: value.sources,
        },
      };
    },
  };
}
