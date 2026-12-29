import { CueError, fail, limits } from "./ast.js";
import type { Expr, Span } from "./ast.js";
import { jsonStream, jsonTokens, validJson } from "./json-text.js";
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

/** Decode JSON source with the same token, depth, and number limits for authored and supplied text. */
export function decodeJson(
  text: string,
  stream: boolean,
  span: Span,
  budget: Budget,
  lower: (document: Expr) => Choice,
): Choice {
  const sources = [span];
  const bottom: Choice = { branches: [], sources };
  budget.consume(span, 1 + Math.ceil(text.length / 8));
  if (!stream) {
    if (!validJson(text)) return bottom;

    const document = parseJsonDocument(text, span, budget, 1);
    if (document === undefined) return bottom;

    const value = lower(document);
    return { ...value, sources: [span, ...value.sources] };
  }

  const documents: string[] = [];
  if (!jsonStream(text, (document) => {
    budget.consume(span);
    documents.push(document);
  })) return bottom;

  const prefix: Choice[] = [];
  for (const text of documents) {
    const document = parseJsonDocument(text, span, budget, prefix.length + 1);
    if (document === undefined) return bottom;

    prefix.push(lower(document));
  }
  return choice({ kind: "list", prefix, rest: undefined, sources });
}

interface DecodedShape {
  readonly closed?: boolean;
  readonly required?: boolean;
}

/** Lower an already JSON-checked document without a CUE lexical scope. */
export function jsonDocumentValue(expr: Expr, budget: Budget, depth = 0, shape?: DecodedShape): Choice {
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
        prefix: expr.prefix.map((item) => jsonDocumentValue(item, budget, depth + 1, shape)),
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
        const current = jsonDocumentValue(declaration.value, budget, depth + 1, shape);
        const previous = fields.get(name);
        const value = previous ? meet(previous.value, current, budget, depth + 1) : current;
        fields.set(name, { presence: shape?.required === true ? "required" : "regular", value });
      }

      return choice({ kind: "struct", fields, pattern: undefined, closed: shape?.closed === true, authoredFieldOrder: true, sources });
    }
    default:
      return fail("unsupported", "Expected a JSON value", expr.span);
  }
}
