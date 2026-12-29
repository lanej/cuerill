import { CueError, fail, limits } from "./ast.js";
import { resolveFinalDeferred } from "./deferred.js";
import { validFinal } from "./final-validation.js";
import type { Expr, Span } from "./ast.js";
import { jsonStream, jsonTokens, validJson } from "./json-text.js";
import { parse } from "./parser.js";
import { choice, joinSources, meet } from "./value.js";
import type { Atom, Budget, Choice } from "./value.js";

const validTest = { kind: "validJson" } as const;
const htmlEscapes: Readonly<Record<string, string>> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

export function jsonMember(member: string, span: Span): Choice {
  if (member !== "Valid") fail("unsupported", "A CUE encoding/json member must be called", span);

  return choice({ kind: "scalar", type: "string", stringTests: [validTest], sources: [span] });
}

function textArgument(value: Atom | undefined): string | undefined {
  return value?.kind === "scalar" && typeof value.literal === "string" ? value.literal : undefined;
}

function format(
  text: string,
  span: Span,
  budget: Budget,
  indentation?: { prefix: string; unit: string },
): string {
  const chunks: string[] = [];
  let size = 0;
  let depth = 0;
  let previous = "";
  let end = 0;
  function write(chunk: string): void {
    size += chunk.length;
    if (size > limits.string) fail("limit", "JSON formatting exceeds the string limit", span);

    budget.consume(span, 1 + Math.ceil(chunk.length / 32));
    chunks.push(chunk);
  }

  for (const [token, offset] of jsonTokens(text)) {
    if (indentation !== undefined) {
      const close = token === "]" || token === "}";
      const opened = previous === "[" || previous === "{";
      if (close) depth--;

      if ((opened && !close) || previous === "," || (close && !opened)) {
        const { prefix, unit } = indentation;
        if (size + 1 + prefix.length + unit.length * depth > limits.string) {
          fail("limit", "JSON indentation exceeds the string limit", span);
        }

        write("\n" + prefix + unit.repeat(depth));
      } else if (previous === ":") {
        write(" ");
      }

      if (token === "[" || token === "{") depth++;
    }

    write(token);
    previous = token;
    end = offset;
  }

  if (indentation !== undefined) write(text.slice(end));
  return chunks.join("");
}

function parseDocument(text: string, span: Span, budget: Budget, document: number): Expr | undefined {
  const file = span.file + ":json@" + String(span.line) + ":" + String(span.column) + "#" + String(document);
  // JSON permits newlines between tokens where the CUE parser expects a separator.
  const source = "json: (" + format(text, span, budget) + ")";
  if (source.length > limits.source) fail("limit", "JSON document exceeds the CUE source limit", span);

  try {
    const binding = parse(source, file).declarations[0];
    return binding?.kind === "field" ? binding.value : undefined;
  } catch (error) {
    if (!(error instanceof CueError)) throw error;
    if (error.diagnostic.code === "syntax") return undefined;

    throw new CueError({ ...error.diagnostic, sources: [span, ...error.diagnostic.sources] });
  }
}

export function callJson(
  member: string,
  operands: readonly (Atom | undefined)[],
  span: Span,
  budget: Budget,
  evaluate: (expr: Expr) => Choice,
): Choice {
  const sources = [span];
  const bottom = { branches: [], sources };
  if (member === "Valid" && operands.length === 0) return jsonMember(member, span);

  switch (member) {
    case "Valid":
    case "Compact":
    case "Indent":
    case "HTMLEscape":
    case "Unmarshal":
    case "UnmarshalStream":
      break;
    default:
      fail("unsupported", "Unsupported CUE encoding/json function " + member, span);
  }

  if (operands.length !== (member === "Indent" ? 3 : 1)) return bottom;

  const text = textArgument(operands[0]);
  if (text === undefined) return bottom;

  budget.consume(span, 1 + Math.ceil(text.length / 8));
  if (member === "HTMLEscape") {
    let size = text.length;
    const literal = text.replace(/[<>&\u2028\u2029]/g, (character) => {
      size += 5;
      if (size > limits.string) fail("limit", "JSON HTML escaping exceeds the string limit", span);

      return htmlEscapes[character] ?? character;
    });
    budget.consume(span, Math.ceil(size / 32));
    return choice({ kind: "scalar", type: "string", literal, sources });
  }

  if (member === "UnmarshalStream") {
    const documents: string[] = [];
    const valid = jsonStream(text, (document) => {
      budget.consume(span);
      documents.push(document);
    });
    if (!valid) return bottom;

    const prefix: Choice[] = [];
    for (const document of documents) {
      const value = parseDocument(document, span, budget, prefix.length + 1);
      if (value === undefined) return bottom;

      prefix.push(evaluate(value));
    }
    return choice({ kind: "list", prefix, rest: undefined, sources });
  }

  const valid = validJson(text);
  if (member === "Valid") return choice({ kind: "scalar", type: "bool", literal: valid, sources });
  if (!valid) return bottom;

  if (member === "Unmarshal") {
    const document = parseDocument(text, span, budget, 1);
    if (document === undefined) return bottom;

    const value = evaluate(document);
    return { ...value, sources: [span, ...value.sources] };
  }

  const prefix = textArgument(operands[1]);
  const unit = textArgument(operands[2]);
  if (member === "Indent" && (prefix === undefined || unit === undefined)) return bottom;

  const indentation = prefix !== undefined && unit !== undefined ? { prefix, unit } : undefined;
  const literal = format(text, span, budget, indentation);
  return choice({ kind: "scalar", type: "string", literal, sources });
}


export function validateJson(
  input: Atom | undefined,
  schema: Choice,
  span: Span,
  budget: Budget,
  evaluate: (expr: Expr) => Choice,
  needsResolution: (value: Choice) => boolean,
): Choice {
  const sources = [span];
  const bottom = { branches: [], sources };
  const text = textArgument(input);
  if (text === undefined) return bottom;

  budget.consume(span, 1 + Math.ceil(text.length / 8));
  if (!validJson(text)) return bottom;

  const document = parseDocument(text, span, budget, 1);
  if (document === undefined) return bottom;

  const unified = meet(evaluate(document), schema, budget);
  try {
    const value = needsResolution(unified) ? resolveFinalDeferred(unified, budget) : unified;
    if (!validFinal(value, budget)) return { branches: [], sources: joinSources(sources, unified.sources) };

    return choice({ kind: "scalar", type: "bool", literal: true, sources });
  } catch (error) {
    if (!(error instanceof CueError)) throw error;

    const diagnostic = error.diagnostic;
    const at = joinSources(sources, diagnostic.sources);
    if (diagnostic.code === "conflict" || diagnostic.code === "type" || diagnostic.code === "required") {
      return { branches: [], sources: at };
    }

    if (diagnostic.code === "incomplete") {
      throw new CueError({
        ...diagnostic,
        code: "unsupported",
        message: "CUE JSON final validation cannot resolve a schema dependency",
        sources: at,
      });
    }

    throw new CueError({ ...diagnostic, sources: at });
  }
}
