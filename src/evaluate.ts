import { CueError, limits, present } from "./ast.js";
import type { Diagnostic, ErrorCode, Path, Scalar, Span } from "./ast.js";
import type { Atom, Choice } from "./value.js";

export type Json = Scalar | Json[] | { [key: string]: Json };

export function issue(code: ErrorCode, message: string, path: Path, sources: readonly Span[]): CueError {
  return new CueError({ code, message, path, sources });
}

function encode(value: Json): string {
  if (Array.isArray(value)) {
    return "[" + value.map(encode).join(",") + "]";
  }

  if (value !== null && typeof value === "object") {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + encode(present(value[key])))
        .join(",") +
      "}"
    );
  }

  return JSON.stringify(value);
}

class Exporter {
  private remaining: number = limits.work;
  private characters = 0;

  fromChoice(value: Choice, path: Path): Json {
    if (--this.remaining < 0 || path.length > limits.depth) {
      throw issue("limit", "CUE export work limit exceeded", path, value.sources);
    }

    if (value.branches.length === 0) {
      throw issue("conflict", "Incompatible CUE constraints", path, value.sources);
    }

    if (value.unresolvedDefaults === true && value.branches.length > 1) {
      throw issue(
        "unsupported",
        "Nested defaults on the right of an unresolved conjunction require branch-local evaluation",
        path,
        value.sources,
      );
    }

    const candidates = value.defaults && value.defaults.length > 0 ? value.defaults : value.branches;
    if (candidates.length === 1) {
      return this.fromAtom(present(candidates[0]), path);
    }
    // Even when one candidate is concrete, another incomplete candidate can
    // still take precedence in CUE. Do not pick the first candidate that exports.

    const exported = candidates.map((candidate) => this.fromAtom(candidate, path));
    const first = present(exported[0]);
    const canonical = encode(first);
    if (exported.every((candidate) => encode(candidate) === canonical)) {
      return first;
    }

    throw issue("incomplete", "Disjunction does not resolve to a single concrete value", path, value.sources);
  }

  private fromAtom(atom: Atom, path: Path): Json {
    switch (atom.kind) {
      case "scalar":
        if ("literal" in atom) {
          if (typeof atom.literal === "string") {
            this.characters += atom.literal.length;
          }

          if (this.characters > limits.source) {
            throw issue("limit", "CUE export text limit exceeded", path, atom.sources);
          }

          return atom.literal;
        }

        throw issue("incomplete", "Cannot export an unconstrained value", path, atom.sources);
      case "list":
        return atom.prefix.map((item, index) => this.fromChoice(item, [...path, index]));
      case "struct": {
        const entries: [string, Json][] = [];
        for (const [key, field] of atom.fields) {
          if (field.presence === "optional") {
            continue;
          }

          if (field.presence === "required") {
            throw issue("required", "Required field has no value", [...path, key], field.value.sources);
          }

          this.characters += key.length;
          if (this.characters > limits.source) {
            throw issue("limit", "CUE export text limit exceeded", path, atom.sources);
          }

          entries.push([key, this.fromChoice(field.value, [...path, key])]);
        }
        const object: { [key: string]: Json } = Object.fromEntries(entries);
        Object.setPrototypeOf(object, null);
        return object;
      }
    }
  }
}

export type Evaluation =
  | { readonly ok: true; readonly value: Json }
  | { readonly ok: false; readonly error: Diagnostic };

export function evaluate(value: Choice): Evaluation {
  try {
    return { ok: true, value: new Exporter().fromChoice(value, []) };
  } catch (error) {
    if (error instanceof CueError) {
      return { ok: false, error: error.diagnostic };
    }

    throw error;
  }
}

export function exportJson(value: Choice): string {
  return encode(new Exporter().fromChoice(value, []));
}
