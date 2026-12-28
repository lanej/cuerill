import { CueError, fail } from "./ast.js";
import type { Span } from "./ast.js";
import { inspectFinalDeferred, resolveFinalDeferred } from "./deferred.js";
import { finalValidationBudget, isFinalValidationBudget, validFinal } from "./final-validation.js";
import { jsonDocumentValue, parseJsonDocument } from "./json-document.js";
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

/** A bare schema reference is evaluated independently before JSON unification. */
export function checkJsonSchemaBeforeData(
  schema: Choice,
  span: Span,
  budget: Budget,
  named: boolean,
): "conflict" | "unsupported" | undefined {
  if (!named && schema.branches.length < 2) return undefined;

  const validation = finalValidationBudget(budget, span);
  let inspected: ReturnType<typeof inspectFinalDeferred>;
  try {
    inspected = inspectFinalDeferred(schema, validation, named);
  } catch (error) {
    if (!(error instanceof CueError) || error.diagnostic.code === "limit") throw error;

    // Named schemas have already attempted to compile this pattern. Data
    // cannot repair that error by overriding a default.
    if (named && error instanceof RegexCompileError) throw error;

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
