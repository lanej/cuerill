import { CueBytes, isByteInput } from "./bytes.js";
import { CueError, limits, wellFormed } from "./ast.js";
import type { ErrorCode, Path, Scalar, Span } from "./ast.js";
import { normalizeFieldName, streamSafeLabelLimit } from "./field-name.js";
import { Budget, choice, isNumber, meet } from "./value.js";
import type { Choice, FieldValue, Kind } from "./value.js";

function issue(code: ErrorCode, message: string, path: Path, sources: readonly Span[]): CueError {
  return new CueError({ code, message, path, sources });
}

export const inputSpan: Span = Object.freeze({ file: "<data>", start: 0, end: 0, line: 1, column: 1 });

export class DataReader {
  private readonly sources = [inputSpan];
  private readonly active = new Set<object>();
  private remaining: number = limits.work;
  private text: number = limits.source;
  private mergeBudget: Budget | undefined;

  constructor(
    private readonly budget?: Budget,
    private readonly baseDepth = 0,
    private readonly shareText?: (units: number) => boolean,
    private readonly closed = false,
  ) {}

  read(input: unknown, path: Path): Choice {
    this.budget?.consume(inputSpan);
    if (--this.remaining < 0 || this.baseDepth + path.length > limits.depth) {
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
      return this.literal(input === 0 ? 0 : input, Number.isInteger(input) ? "int" : "float");
    }

    if (typeof input !== "object") {
      throw issue("type", "Expected a JSON-compatible value with safe numeric precision", path, this.sources);
    }

    if (isByteInput(input)) {
      if (input.length > limits.string || !this.spendText(input.length)) {
        throw issue("limit", "External byte data exceeds the text limit", path, this.sources);
      }

      return this.literal(CueBytes.from(input), "bytes");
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

  private spendText(units: number): boolean {
    if (this.shareText !== undefined) return this.shareText(units);

    this.text -= units;
    return this.text >= 0;
  }

  private readText(text: string, path: Path): void {
    if (text.length > limits.string || !this.spendText(text.length)) {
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

      const rawPath = [...path, key];
      this.readText(key, rawPath);
      const name = normalizeFieldName(key);
      if (name === undefined) throw issue("unsupported", streamSafeLabelLimit, rawPath, this.sources);

      const at = name === key ? rawPath : [...path, name];
      const current = this.property(input, key, at);
      const previous = fields.get(name);
      const value = previous
        ? meet(previous.value, current, this.budget ?? (this.mergeBudget ??= new Budget()), this.baseDepth + at.length)
        : current;
      fields.set(name, { presence: "regular", value });
    }
    return choice({ kind: "struct", fields, pattern: undefined, closed: this.closed, sources: this.sources });
  }
}
