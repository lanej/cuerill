import { fail, limits, present } from "./ast.js";
import type { Scalar, Span } from "./ast.js";
import { builtinOperand, utf8Length } from "./builtins.js";
import { violatesPresentListConstraints } from "./list-constraints.js";
import { matchesStringTests, runeCount, stringTestsWork } from "./string-tests.js";
import type { ContentTest } from "./string-tests.js";
import { choice } from "./value.js";
import type { Atom, Budget, Choice, Kind } from "./value.js";

function text(atom: Atom | undefined): string | undefined {
  return atom?.kind === "scalar" && typeof atom.literal === "string" ? atom.literal : undefined;
}

function integer(atom: Atom | undefined): number | undefined {
  if (atom?.kind !== "scalar" || atom.type !== "int") return undefined;
  if (typeof atom.literal === "bigint") {
    fail("unsupported", "CUE standard-library count exceeds the supported JavaScript range", present(atom.sources[0]));
  }

  return typeof atom.literal === "number" ? atom.literal : undefined;
}

function whitespace(code: number): boolean {
  // Go's unicode.IsSpace includes NEL and excludes the byte-order mark.
  return (
    (code >= 9 && code <= 13) ||
    code === 0x20 ||
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function trimSpace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && whitespace(value.charCodeAt(start))) start++;
  while (end > start && whitespace(value.charCodeAt(end - 1))) end--;
  return value.slice(start, end);
}

function replace(
  value: string,
  needle: string,
  replacement: string,
  count: number,
  span: Span,
  budget: Budget,
): string {
  if (count === 0 || needle === replacement) return value;

  const parts: string[] = [];
  let size = 0;
  let remaining = count < 0 ? Number.POSITIVE_INFINITY : count;
  const append = (part: string) => {
    size += part.length;
    if (size > limits.string) fail("limit", "CUE strings.Replace output exceeds the string limit", span);

    budget.consume(span, 1 + Math.ceil(part.length / 32));
    parts.push(part);
  };

  if (needle === "") {
    append(replacement);
    remaining--;
    for (const character of value) {
      append(character);
      if (remaining > 0) {
        append(replacement);
        remaining--;
      }
    }
  } else {
    budget.consume(span, stringTestsWork(value, [{ kind: "contains", text: needle }]));
    let start = 0;
    while (remaining > 0) {
      const index = value.indexOf(needle, start);
      if (index < 0) break;

      append(value.slice(start, index));
      append(replacement);
      start = index + needle.length;
      remaining--;
    }
    append(value.slice(start));
  }

  return parts.join("");
}

function testName(name: string): ContentTest["kind"] | undefined {
  switch (name) {
    case "MinRunes":
      return "minRunes";
    case "MaxRunes":
      return "maxRunes";
    case "Contains":
      return "contains";
    case "HasPrefix":
      return "prefix";
    case "HasSuffix":
      return "suffix";
    default:
      return undefined;
  }
}

function createTest(kind: ContentTest["kind"], argument: Atom | undefined): ContentTest | undefined {
  if (kind === "minRunes" || kind === "maxRunes") {
    const count = integer(argument);
    return count === undefined ? undefined : { kind, count };
  }

  const content = text(argument);
  return content === undefined ? undefined : { kind, text: content };
}

export function callStrings(name: string, args: readonly (Atom | undefined)[], span: Span, budget: Budget): Choice {
  const sources = [span];
  for (const argument of args) {
    budget.consume(span);
    if (argument) {
      for (const origin of argument.sources) {
        if (sources.length >= 16) break;

        if (!sources.includes(origin)) sources.push(origin);
      }
    }
  }

  const bottom: Choice = { branches: [], sources };
  const scalar = (type: Kind, literal: Scalar) => choice({ kind: "scalar", type, literal, sources });
  const list = (prefix: readonly Choice[]) => choice({ kind: "list", prefix, rest: undefined, sources });
  const first = args[0];
  const value = text(first);
  const separator = text(args[1]);
  const kind = testName(name);

  if (kind !== undefined) {
    const test = createTest(kind, args.at(-1));
    if (!test) return bottom;

    if (args.length === 1) {
      return choice({ kind: "scalar", type: "string", stringTests: [test], sources });
    }

    if (args.length !== 2 || value === undefined) return bottom;

    budget.consume(span, stringTestsWork(value, [test]));
    return scalar("bool", matchesStringTests(value, [test]));
  }

  if (name === "Join") {
    if (
      args.length !== 2 ||
      first?.kind !== "list" ||
      first.lengthBounds?.withoutShape === true ||
      violatesPresentListConstraints(first, (units) => {
        budget.consume(span, units);
      }) ||
      separator === undefined
    ) {
      return bottom;
    }

    const parts: string[] = [];
    let size = separator.length * Math.max(0, first.prefix.length - 1);
    for (const item of first.prefix) {
      budget.consume(span);
      const part = text(builtinOperand(item, budget, span));
      if (part === undefined) return bottom;

      size += part.length;
      parts.push(part);
    }
    if (size > limits.string) fail("limit", "CUE strings.Join output exceeds the string limit", span);

    budget.consume(span, 1 + Math.ceil(size / 32));
    return scalar("string", parts.join(separator));
  }

  if (
    ![
      "TrimPrefix",
      "TrimSuffix",
      "TrimSpace",
      "Runes",
      "Split",
      "Repeat",
      "Replace",
      "Count",
      "Index",
      "LastIndex",
    ].includes(name)
  ) {
    fail("unsupported", `Unsupported CUE strings function ${name}`, span);
  }

  if (value === undefined) return bottom;

  budget.consume(span, 1 + Math.ceil(value.length / 32));

  switch (name) {
    case "TrimPrefix":
      if (args.length !== 2 || separator === undefined) return bottom;

      return scalar("string", value.startsWith(separator) ? value.slice(separator.length) : value);
    case "TrimSuffix":
      if (args.length !== 2 || separator === undefined) return bottom;

      return scalar("string", value.endsWith(separator) ? value.slice(0, value.length - separator.length) : value);
    case "TrimSpace":
      return args.length === 1 ? scalar("string", trimSpace(value)) : bottom;
    case "Runes": {
      if (args.length !== 1) return bottom;

      const runes: Choice[] = [];
      for (const character of value) {
        budget.consume(span);
        runes.push(scalar("int", present(character.codePointAt(0))));
      }
      return list(runes);
    }
    case "Repeat": {
      const count = integer(args[1]);
      if (args.length !== 2 || count === undefined || count < 0) return bottom;

      const size = value.length * count;
      if (size > limits.string) fail("limit", "CUE strings.Repeat output exceeds the string limit", span);

      budget.consume(span, 1 + Math.ceil(size / 32));
      return scalar("string", value.repeat(count));
    }
    case "Replace": {
      const replacement = text(args[2]);
      const count = integer(args[3]);
      if (args.length !== 4 || separator === undefined || replacement === undefined || count === undefined) {
        return bottom;
      }

      return scalar("string", replace(value, separator, replacement, count, span, budget));
    }
    case "Index":
    case "LastIndex": {
      if (args.length !== 2 || separator === undefined) return bottom;

      budget.consume(span, stringTestsWork(value, [{ kind: "contains", text: separator }]));
      const index = name === "Index" ? value.indexOf(separator) : value.lastIndexOf(separator);
      return scalar("int", index < 0 ? -1 : utf8Length(value.slice(0, index), budget, span));
    }
    case "Count":
    case "Split": {
      if (args.length !== 2 || separator === undefined) return bottom;

      if (separator === "") {
        if (name === "Count") return scalar("int", runeCount(value) + 1);

        const pieces: Choice[] = [];
        for (const character of value) {
          budget.consume(span);
          pieces.push(scalar("string", character));
        }
        return list(pieces);
      }

      budget.consume(span, stringTestsWork(value, [{ kind: "contains", text: separator }]));
      let start = 0;
      let count = 0;
      const pieces: Choice[] = [];
      for (let index = value.indexOf(separator); index >= 0; index = value.indexOf(separator, start)) {
        budget.consume(span);
        if (name === "Split") pieces.push(scalar("string", value.slice(start, index)));

        start = index + separator.length;
        count++;
      }
      if (name === "Count") return scalar("int", count);

      pieces.push(scalar("string", value.slice(start)));
      return list(pieces);
    }
    default:
      return bottom;
  }
}
