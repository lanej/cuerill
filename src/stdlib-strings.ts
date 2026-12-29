import { fail, limits, present } from "./ast.js";
import type { Scalar, Span } from "./ast.js";
import { builtinOperand, utf8Length } from "./builtins.js";
import { violatesPresentListConstraints } from "./list-constraints.js";
import { matchesStringTests, runeCount, stringTestsWork } from "./string-tests.js";
import type { ContentTest } from "./string-tests.js";
import {
  classifyCallArgument,
  invalidCallArgument,
  pendingCallArgument,
  readCallArgument,
  readTextArgument as text,
} from "./call-argument.js";
import type { CallArgumentKind } from "./call-argument.js";
import { choice } from "./value.js";
import type { Atom, Budget, Choice, Kind } from "./value.js";
import type { ScalarCall } from "./scalar-call.js";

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

export function createStringTest(kind: ContentTest["kind"], argument: Scalar | undefined): ContentTest | undefined {
  if (kind === "minRunes" || kind === "maxRunes") {
    return typeof argument === "number" && Number.isSafeInteger(argument) ? { kind, count: argument } : undefined;
  }

  return typeof argument === "string" ? { kind, text: argument } : undefined;
}

const scalarCalls = new Map<string, ScalarCall>();
function defineScalarCalls(
  names: readonly string[],
  parameters: readonly CallArgumentKind[],
  result: ScalarCall["result"],
): void {
  for (const name of names) {
    const test = testName(name);
    scalarCalls.set(name, {
      module: "strings",
      name,
      parameters,
      result,
      run: (args, span, budget) => runScalarStringCall(name, parameters, test, args, span, budget),
      ...(test === undefined ? {} : { test }),
    });
  }
}

defineScalarCalls(["TrimSpace"], ["string"], "string");
defineScalarCalls(["TrimPrefix", "TrimSuffix"], ["string", "string"], "string");
defineScalarCalls(["Repeat"], ["string", "int"], "string");
defineScalarCalls(["Replace"], ["string", "string", "string", "int"], "string");
defineScalarCalls(["Count", "Index", "LastIndex"], ["string", "string"], "int");
defineScalarCalls(["Contains", "HasPrefix", "HasSuffix"], ["string", "string"], "bool");
defineScalarCalls(["MinRunes", "MaxRunes"], ["string", "int"], "bool");

export function scalarStringCall(name: string): ScalarCall | undefined {
  return scalarCalls.get(name);
}

export function runStringValidator(
  kind: ContentTest["kind"],
  value: string,
  argument: Scalar | undefined,
  span: Span,
  budget: Budget,
): boolean | undefined {
  const test = createStringTest(kind, argument);
  if (test === undefined) return undefined;

  const tests = [test];
  budget.consume(span, stringTestsWork(value, tests));

  return matchesStringTests(value, tests);
}

function runScalarStringCall(
  name: string,
  parameters: readonly CallArgumentKind[],
  test: ContentTest["kind"] | undefined,
  args: readonly (Scalar | undefined)[],
  span: Span,
  budget: Budget,
): boolean | string | number | undefined {
  for (let index = 0; index < parameters.length; index++) {
    budget.consume(span);
    const argument = args[index];
    if (parameters[index] === "string" ? typeof argument !== "string" : !Number.isSafeInteger(argument)) {
      return undefined;
    }
  }

  const [value, second, replacement, count] = args;
  if (typeof value !== "string") return undefined;

  if (test !== undefined) return runStringValidator(test, value, second, span, budget);

  budget.consume(span, 1 + Math.ceil(value.length / 32));
  if (name === "TrimSpace") return trimSpace(value);

  if (name === "Repeat" && typeof second === "number") {
    if (second < 0) return undefined;

    const size = value.length * second;
    if (size > limits.string) fail("limit", "CUE strings.Repeat output exceeds the string limit", span);

    budget.consume(span, 1 + Math.ceil(size / 32));

    return value.repeat(second);
  }

  if (typeof second !== "string") return undefined;

  switch (name) {
    case "TrimPrefix":
      return value.startsWith(second) ? value.slice(second.length) : value;
    case "TrimSuffix":
      return value.endsWith(second) ? value.slice(0, value.length - second.length) : value;
    case "Replace":
      return typeof replacement === "string" && typeof count === "number"
        ? replace(value, second, replacement, count, span, budget)
        : undefined;
    case "Index":
    case "LastIndex": {
      budget.consume(span, stringTestsWork(value, [{ kind: "contains", text: second }]));
      const index = name === "Index" ? value.indexOf(second) : value.lastIndexOf(second);

      return index < 0 ? -1 : utf8Length(value.slice(0, index), budget, span);
    }
    case "Count": {
      if (second === "") return runeCount(value) + 1;

      budget.consume(span, stringTestsWork(value, [{ kind: "contains", text: second }]));
      let result = 0;
      for (let index = value.indexOf(second); index >= 0; index = value.indexOf(second, index + second.length)) {
        budget.consume(span);
        result++;
      }

      return result;
    }
    default:
      return undefined;
  }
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
  const first = args[0];
  const value = text(first);
  const separator = text(args[1]);
  const kind = testName(name);
  if (kind !== undefined && args.length === 1) {
    const argument = readCallArgument(kind === "minRunes" || kind === "maxRunes" ? "int" : "string", args[0]);
    const test = createStringTest(kind, argument);

    return test === undefined
      ? bottom
      : choice({
          kind: "scalar",
          type: "string",
          stringTests: [test],
          sources,
        });
  }

  const call = scalarStringCall(name);
  if (call !== undefined) {
    if (call.parameters.length !== args.length) return bottom;

    const result = call.run(
      call.parameters.map((parameter, index) => readCallArgument(parameter, args[index])),
      span,
      budget,
    );

    return result === undefined ? bottom : scalar(call.result, result);
  }

  if (name === "Join") {
    if (args.length !== 2 || separator === undefined) return bottom;

    const joined = joinCueList(first, separator, span, budget);
    return typeof joined === "string" ? scalar("string", joined) : bottom;
  }

  if (!isStringListFunction(name)) {
    fail("unsupported", `Unsupported CUE strings function ${name}`, span);
  }

  if (value === undefined || (name === "Runes" ? args.length !== 1 : args.length !== 2 || separator === undefined)) {
    return bottom;
  }

  return stringListValue(name, value, separator ?? "", sources, budget);
}

export function joinStringValues<T extends symbol | undefined>(
  count: number,
  separator: string,
  span: Span,
  budget: Budget,
  read: (index: number) => string | T,
): string | T {
  const parts: string[] = [];
  let size = separator.length * Math.max(0, count - 1);
  for (let index = 0; index < count; index++) {
    budget.consume(span);
    const part = read(index);
    if (typeof part !== "string") return part;

    size += part.length;
    parts.push(part);
  }

  if (size > limits.string) fail("limit", "CUE strings.Join output exceeds the string limit", span);

  budget.consume(span, 1 + Math.ceil(size / 32));
  return parts.join(separator);
}

export function joinCueList(
  atom: Atom | undefined,
  separator: string,
  span: Span,
  budget: Budget,
  final = false,
): string | typeof pendingCallArgument | undefined {
  if (atom?.kind !== "list") return undefined;

  if (atom.lengthBounds?.withoutShape === true) return pendingCallArgument;

  const length = atom.lengthBounds;
  const pendingMinimum =
    final && atom.rest !== undefined && length !== undefined && atom.prefix.length < length.minimum;
  // Final leaves an open list's minimum pending, even when another bound
  // would prevent extension. Its other tests still apply to the prefix.
  const checked = pendingMinimum ? { ...atom, lengthBounds: { ...length, minimum: atom.prefix.length } } : atom;
  if (
    violatesPresentListConstraints(checked, (units) => {
      budget.consume(span, units);
    })
  ) {
    return undefined;
  }

  if (pendingMinimum) return pendingCallArgument;

  return joinStringValues(atom.prefix.length, separator, span, budget, (index) => {
    const element = present(atom.prefix[index]);
    if (element.branches.length === 0) return undefined;

    const item = builtinOperand(element, budget, span);
    if (item === undefined) return pendingCallArgument;

    const value = classifyCallArgument("string", item);
    if (typeof value === "string") return value;

    return value === invalidCallArgument ? undefined : pendingCallArgument;
  });
}

export type StringListFunction = "Runes" | "Split";

export function isStringListFunction(name: string | undefined): name is StringListFunction {
  return name === "Runes" || name === "Split";
}

export function stringListItemType(name: StringListFunction): "int" | "string" {
  return name === "Runes" ? "int" : "string";
}

export function stringListValue(
  name: StringListFunction,
  value: string,
  separator: string,
  sources: readonly Span[],
  budget: Budget,
): Choice {
  const prefix: Choice[] = [];
  const type = stringListItemType(name);
  visitStringList(name, value, separator, present(sources[0]), budget, (literal) => {
    prefix.push(choice({ kind: "scalar", type, literal, sources }));
    return true;
  });
  return choice({ kind: "list", prefix, rest: undefined, generatedStringList: true, sources });
}

export function visitStringList(
  name: StringListFunction,
  value: string,
  separator: string,
  span: Span,
  budget: Budget,
  visit: (item: string | number) => boolean,
): boolean {
  budget.consume(span, 1 + Math.ceil(value.length / 32));
  if (name === "Runes" || separator === "") {
    for (const character of value) {
      budget.consume(span);
      if (!visit(name === "Runes" ? present(character.codePointAt(0)) : character)) return false;
    }

    return true;
  }

  budget.consume(span, stringTestsWork(value, [{ kind: "contains", text: separator }]));
  let start = 0;
  for (let index = value.indexOf(separator); index >= 0; index = value.indexOf(separator, start)) {
    budget.consume(span);
    if (!visit(value.slice(start, index))) return false;

    start = index + separator.length;
  }

  budget.consume(span);
  return visit(value.slice(start));
}
