import { CueError, limits, wellFormed } from "./ast.js";
import type { Path, Scalar, Span } from "./ast.js";
import { evaluate, issue } from "./evaluate.js";
import type { Evaluation } from "./evaluate.js";
import { Budget, choice, isNumber, meet } from "./value.js";
import type { Choice, FieldValue, Kind } from "./value.js";

const inputSpan: Span = Object.freeze({ file: "<data>", start: 0, end: 0, line: 1, column: 1 });

class DataReader {
  private readonly sources = [inputSpan];
  private readonly active = new Set<object>();
  private remaining: number = limits.work;
  private text: number = limits.source;

  read(input: unknown, path: Path): Choice {
    if (--this.remaining < 0 || path.length > limits.depth) {
      throw issue("limit", "External data work or nesting limit exceeded", path, this.sources);
    }

    if (input === null) {
      return this.literal(input, "null");
    }

    if (typeof input === "boolean") {
      return this.literal(input, "bool");
    }

    if (typeof input === "string") {
      this.readText(input, path);
      return this.literal(input, "string");
    }

    if (isNumber(input)) {
      return this.literal(input === 0 ? 0 : input, Number.isInteger(input) ? "int" : "number");
    }

    if (typeof input !== "object") {
      throw issue("type", "Expected a JSON-compatible value with safe numeric precision", path, this.sources);
    }

    if (this.active.has(input)) {
      throw issue("cycle", "External data contains a cycle", path, this.sources);
    }

    this.active.add(input);
    const value = Array.isArray(input) ? this.list(input, path) : this.struct(input, path);
    this.active.delete(input);
    return value;
  }

  private literal(literal: Scalar, type: Kind): Choice {
    return choice({ kind: "scalar", type, literal, sources: this.sources });
  }

  private readText(text: string, path: Path): void {
    this.text -= text.length;
    if (text.length > limits.string || this.text < 0) {
      throw issue("limit", "External data text limit exceeded", path, this.sources);
    }

    if (!wellFormed(text)) {
      throw issue("type", "External data contains ill-formed Unicode", path, this.sources);
    }
  }

  private property(input: object, key: string | number, path: Path): Choice {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) {
      throw issue("type", "External data must use dense arrays and own data properties", path, this.sources);
    }

    const value: unknown = descriptor.value;
    return this.read(value, path);
  }

  private list(input: readonly unknown[], path: Path): Choice {
    if (input.length > this.remaining) {
      throw issue("limit", "External data work limit exceeded", path, this.sources);
    }

    const prefix: Choice[] = [];
    for (let index = 0; index < input.length; index++) {
      prefix.push(this.property(input, index, [...path, index]));
    }

    return choice({ kind: "list", prefix, rest: undefined, sources: this.sources });
  }

  private struct(input: object, path: Path): Choice {
    const prototype: unknown = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) {
      throw issue("type", "Expected a plain external data object", path, this.sources);
    }

    const fields = new Map<string, FieldValue>();
    for (const key in input) {
      if (!Object.hasOwn(input, key)) {
        continue;
      }

      const at = [...path, key];
      this.readText(key, at);
      fields.set(key, { presence: "regular", value: this.property(input, key, at) });
    }
    return choice({ kind: "struct", fields, pattern: undefined, closed: false, sources: this.sources });
  }
}

export function complete(schema: Choice, input: unknown, deferred = false): Evaluation {
  try {
    const data = new DataReader().read(input, []);
    return evaluate(meet(schema, data, new Budget()), deferred);
  } catch (error) {
    if (error instanceof CueError) {
      return { ok: false, error: error.diagnostic };
    }

    throw error;
  }
}
