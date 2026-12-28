import { CueError, fail, limits } from "./ast.js";
import type { Expr, Span } from "./ast.js";
import { jsonTokens } from "./json-text.js";
import { parse } from "./parser.js";
import { choice, joinSources, meet } from "./value.js";
import type { Budget, Choice, FieldValue, Kind } from "./value.js";

export function compactJson(text: string, span: Span, budget: Budget): string {
  const tokens: string[] = [];
  for (const [token] of jsonTokens(text)) {
    budget.consume(span, 1 + Math.ceil(token.length / 32));
    tokens.push(token);
  }

  return tokens.join("");
}

export function parseJsonDocument(text: string, span: Span, budget: Budget, document: number): Expr | undefined {
  const file = span.file + ":json@" + String(span.line) + ":" + String(span.column) + "#" + String(document);
  // JSON permits newlines between tokens where the CUE parser expects a separator.
  const source = "json: (" + compactJson(text, span, budget) + ")";
  if (source.length > limits.source) fail("limit", "JSON document exceeds the CUE source limit", span);

  try {
    const binding = parse(source, file).declarations[0];
    return binding?.kind === "field" ? binding.value : undefined;
  } catch (error) {
    if (!(error instanceof CueError)) throw error;
    if (error.diagnostic.code === "syntax") return undefined;

    throw new CueError({ ...error.diagnostic, sources: joinSources([span], error.diagnostic.sources) });
  }
}

/** Lower an already JSON-checked document without a CUE lexical scope. */
export function jsonDocumentValue(expr: Expr, budget: Budget, depth = 0): Choice {
  const sources = [expr.span];
  budget.consume(expr.span);
  if (depth > limits.depth) fail("limit", "JSON document nesting limit exceeded", expr.span);

  switch (expr.kind) {
    case "literal": {
      const { value, numberText } = expr;
      let type: Kind;
      if (value === null) type = "null";
      else if (typeof value === "boolean") type = "bool";
      else if (typeof value === "string") type = "string";
      else type = expr.decimal === true ? "float" : "int";

      return choice({ kind: "scalar", type, literal: value, sources, ...(numberText === undefined ? {} : { numberText }) });
    }
    case "list":
      return choice({
        kind: "list",
        prefix: expr.prefix.map((item) => jsonDocumentValue(item, budget, depth + 1)),
        rest: undefined,
        sources,
      });
    case "struct": {
      const fields = new Map<string, FieldValue>();
      for (const declaration of expr.declarations) {
        if (declaration.kind !== "field" || declaration.presence !== "regular") {
          fail("unsupported", "Expected an ordinary field in a JSON document", declaration.span);
        }

        const { name } = declaration;
        const current = jsonDocumentValue(declaration.value, budget, depth + 1);
        const previous = fields.get(name);
        const value = previous ? meet(previous.value, current, budget, depth + 1) : current;
        fields.set(name, { presence: "regular", value });
      }

      return choice({ kind: "struct", fields, pattern: undefined, closed: false, authoredFieldOrder: true, sources });
    }
    default:
      return fail("unsupported", "Expected a JSON value", expr.span);
  }
}
