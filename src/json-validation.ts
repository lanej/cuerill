import { CueError, fail, limits, present } from "./ast.js";
import type { Span } from "./ast.js";
import { inspectFinalDeferred, ListCallIndexPhaseError, resolveFinalDeferred } from "./deferred.js";
import { finalValidationBudget, isFinalValidationBudget, validFinal } from "./final-validation.js";
import { jsonDocumentValue, parseJsonDocument } from "./json-document.js";
import { arithmeticSource } from "./arithmetic-plan.js";
import { isNestedScalarCall } from "./scalar-call.js";
import { hasListTests } from "./list-constraints.js";
import { validJson } from "./json-text.js";
import { RegexCompileError } from "./re2-syntax.js";
import { activateConditionalDefaults, joinSources, meet, viable } from "./value.js";
import type { Budget, Choice } from "./value.js";

export interface JsonSchemaTest {
  readonly kind: "jsonSchema";
  readonly schema: Choice;
  readonly span: Span;
  readonly deferred: boolean;
  readonly needsBranchCheck?: true;
}

function checkFinalValidatorGroups(schema: Choice, budget: Budget, seen = new WeakSet<Choice>(), depth = 0): void {
  const span = present(schema.sources[0]);
  budget.consume(span);
  if (depth > limits.depth) fail("limit", "CUE JSON schema inspection depth limit exceeded", span);

  if (seen.has(schema)) return;

  seen.add(schema);
  const check = (child: Choice) => {
    checkFinalValidatorGroups(child, budget, seen, depth + 1);
  };
  for (const atom of schema.branches) {
    budget.consume(span);
    if (atom.kind === "recursive" && atom.definition.body !== undefined) check(atom.definition.body);

    if (atom.kind === "list") {
      for (const item of atom.prefix) check(item);

      if (atom.rest !== undefined) check(atom.rest);
    }

    if (atom.kind !== "struct") continue;

    for (const field of atom.fields.values()) {
      if (field.references !== undefined) {
        budget.consume(span, field.references.length);
        const slice = field.references.find((reference) => {
          if (reference.operation !== "listSlice") return false;

          const bounds = [reference.plan.start, reference.plan.end].filter((bound) => typeof bound === "object");
          return !reference.plan.explicitList || bounds.length === 0 || bounds.some((bound) => "plan" in bound);
        });
        if (slice !== undefined) {
          fail("unsupported", "CUE JSON Final needs deferred list slice closure before applying its input", slice.span);
        }

        if (
          field.value.branches.length > 1 &&
          field.references.some(
            (reference) =>
              reference.operation === "listValidator" ||
              reference.operation === "stringList" ||
              reference.operation === "stringJoin" ||
              reference.operation === "numericReduction" ||
              reference.operation === "listTransform",
          ) &&
          field.value.branches.some(hasListTests)
        ) {
          fail(
            "unsupported",
            "CUE JSON validation needs branch-local checks for a live list validator and a fixed list test in a disjunction",
            present(field.value.sources[0]),
          );
        }

        if (
          field.references.some(
            (reference) => reference.operation === "jsonDecode" && reference.plan.independentShape === true,
          )
        ) {
          fail(
            "unsupported",
            "CUE JSON validation needs deferred closure for a live decoder unified with an independent struct schema",
            present(field.value.sources[0]),
          );
        }

        if (
          field.value.branches.some((branch) => branch.kind === "scalar" && branch.stringTests !== undefined) &&
          field.references.some((reference) => {
            if (
              reference.operation === "jsonDecode" ||
              reference.operation === "jsonMarshal" ||
              reference.operation === "stringJoin" ||
              reference.operation === "numericReduction" ||
              reference.operation === "listTransform"
            ) {
              return true;
            }

            if (reference.operation === "scalarCall") {
              return (
                reference.plan.call?.module === "time" ||
                reference.plan.arguments.some((argument) => isNestedScalarCall(argument) || arithmeticSource(argument))
              );
            }

            if (reference.operation === "predicate" || reference.operation === "interpolation") {
              return reference.hasScalarCalls === true;
            }

            return (
              reference.operation === "arithmetic" &&
              reference.plan.some((step) => {
                budget.consume(step.span);

                return step.kind === "call";
              })
            );
          })
        ) {
          fail(
            "unsupported",
            "CUE JSON validation needs deferred built-in tests alongside live scalar calls on the same field",
            present(field.value.sources[0]),
          );
        }

        const validators = field.references.filter(
          (reference) => reference.operation === "scalarCall" && reference.plan.validator !== undefined,
        );
        if (
          validators.length > 0 &&
          field.references.some(
            (reference) =>
              reference.operation === "stringJoin" ||
              reference.operation === "numericReduction" ||
              reference.operation === "listTransform",
          ) &&
          field.value.branches.some((branch) => branch.kind === "scalar" && branch.regex !== undefined)
        ) {
          fail(
            "unsupported",
            "CUE JSON validation needs deferred grouping for a list-derived value, a string validator, and a regex",
            present(field.value.sources[0]),
          );
        }

        if (
          validators.length > 1 &&
          field.value.branches.some((branch) => branch.kind === "scalar" && branch.regex !== undefined)
        ) {
          fail(
            "unsupported",
            "CUE JSON validation needs branch-local checks for grouped string validators and a fixed regex",
            present(field.value.sources[0]),
          );
        }
      }

      check(field.value);
    }

    if (atom.pattern !== undefined) check(atom.pattern);

    for (const rule of atom.labelRules ?? []) check(rule.value);
  }
}

/** A bare schema reference is evaluated independently before JSON unification. */
export function checkJsonSchemaBeforeData(
  schema: Choice,
  span: Span,
  budget: Budget,
  named: boolean,
): "conflict" | "unsupported" | undefined {
  checkFinalValidatorGroups(schema, budget);
  if (!named && schema.branches.length < 2) return undefined;

  const validation = finalValidationBudget(budget, span);
  let inspected: ReturnType<typeof inspectFinalDeferred>;
  try {
    inspected = inspectFinalDeferred(schema, validation, named);
  } catch (error) {
    if (!(error instanceof CueError) || error.diagnostic.code === "limit") throw error;

    // Named schemas have already attempted to compile this pattern. Data
    // cannot repair that error by overriding a default.
    if (named && (error instanceof RegexCompileError || error instanceof ListCallIndexPhaseError)) throw error;

    // A schema that still needs its input is checked after unification.
    return named && (error.diagnostic.code === "conflict" || error.diagnostic.code === "type") ? "conflict" : undefined;
  }

  if (inspected.allRootArmsPending) return "unsupported";

  if (!named) return undefined;

  const viableSchema = inspected.value.branches.some((branch) => viable(branch, validation));

  return viableSchema && validFinal(inspected.value, validation, 0, false) ? undefined : "conflict";
}

export function validJsonAgainstSchema(text: string, test: JsonSchemaTest, budget: Budget): boolean {
  const { schema, span, deferred } = test;
  budget.consume(span, 1 + Math.ceil(text.length / 8));
  if (!validJson(text)) return false;

  const document = parseJsonDocument(text, span, budget, 1);
  if (document === undefined) return false;

  if (test.needsBranchCheck === true) {
    fail("unsupported", "CUE JSON validation needs branch-local checks before applying data", span);
  }

  try {
    // A validator invoked inside Final can remain incomplete. Its conflicts
    // still count, but missing required fields belong to its own final pass.
    const required = !isFinalValidationBudget(budget);
    const validation = finalValidationBudget(budget, span);
    if (
      schema.branches.length > 0 &&
      schema.branches.every((branch) => {
        if (branch.kind !== "struct" || branch.conditionalGuards === undefined) return false;

        validation.consume(span);

        return true;
      })
    ) {
      // CUE evaluates direct guard conditions before applying the JSON data.
      // Verify that the schema can select an arm without using that data.
      const prepared = activateConditionalDefaults(schema, validation);
      if (!prepared.branches.some((branch) => branch.kind === "struct" && branch.conditionalGuards === undefined)) {
        fail("unsupported", "CUE JSON validation needs concrete root guards or surviving defaults", span);
      }
    }

    const unified = meet(jsonDocumentValue(document, validation), schema, validation);
    const value = deferred ? resolveFinalDeferred(unified, validation, required) : unified;
    return validFinal(value, validation, 0, required);
  } catch (error) {
    if (!(error instanceof CueError)) throw error;

    const diagnostic = error.diagnostic;
    const sources = joinSources([span], diagnostic.sources);
    if (diagnostic.code === "conflict" || diagnostic.code === "type" || diagnostic.code === "required") return false;

    if (diagnostic.code === "incomplete") {
      throw new CueError({
        ...diagnostic,
        code: "unsupported",
        message: "CUE JSON final validation cannot resolve a schema dependency",
        sources,
      });
    }

    throw new CueError({ ...diagnostic, sources });
  }
}
