import { fail, limits, present } from "./ast.js";
import type { Scalar, Span } from "./ast.js";
import { builtinOperand, utf8Length } from "./builtins.js";
import { violatesPresentListConstraints } from "./list-constraints.js";
import { matchesStringTests, runeCount, stringTestsWork } from "./string-tests.js";
import type { ContentTest } from "./string-tests.js";
import { choice } from "./value.js";
import type { Atom, Budget, Choice, Kind, OperandReference } from "./value.js";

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

export function createStringTest(kind: ContentTest["kind"], argument: Scalar | undefined): ContentTest | undefined {
  if (kind === "minRunes" || kind === "maxRunes") {
    return typeof argument === "number" && Number.isSafeInteger(argument) ? { kind, count: argument } : undefined;
  }

  return typeof argument === "string" ? { kind, text: argument } : undefined;
}

type ArgumentKind = "string" | "int";

export interface ScalarStringCall {
  readonly name: string;
  readonly parameters: readonly ArgumentKind[];
  readonly result: ArgumentKind | "bool";
  readonly test?: ContentTest["kind"];
}

export const invalidStringArgument = Symbol("invalid CUE string argument kind");
export const pendingStringArgument = Symbol("incomplete CUE string argument");
export const unresolvedStringArgument = Symbol("unresolved CUE string argument expression");

type StringArgumentState =
  | string
  | number
  | typeof invalidStringArgument
  | typeof pendingStringArgument
  | typeof unresolvedStringArgument
  | undefined;

export type StringCallPlan =
  | {
      readonly call: ScalarStringCall;
      readonly validator?: ContentTest["kind"];
      readonly arguments: readonly (StringArgumentState | OperandReference)[];
      readonly fixed?: never;
    }
  | {
      readonly validator: ContentTest["kind"];
      readonly fixed: Choice;
      readonly call?: never;
      readonly arguments: readonly [];
    };

const scalarCalls = new Map<string, ScalarStringCall>();
function defineScalarCalls(
  names: readonly string[],
  parameters: readonly ArgumentKind[],
  result: ScalarStringCall["result"],
): void {
  for (const name of names) {
    const test = testName(name);
    scalarCalls.set(name, { name, parameters, result, ...(test === undefined ? {} : { test }) });
  }
}

defineScalarCalls(["TrimSpace"], ["string"], "string");
defineScalarCalls(["TrimPrefix", "TrimSuffix"], ["string", "string"], "string");
defineScalarCalls(["Repeat"], ["string", "int"], "string");
defineScalarCalls(["Replace"], ["string", "string", "string", "int"], "string");
defineScalarCalls(["Count", "Index", "LastIndex"], ["string", "string"], "int");
defineScalarCalls(["Contains", "HasPrefix", "HasSuffix"], ["string", "string"], "bool");
defineScalarCalls(["MinRunes", "MaxRunes"], ["string", "int"], "bool");

export function scalarStringCall(name: string): ScalarStringCall | undefined {
  return scalarCalls.get(name);
}

export function readStringArgument(kind: ArgumentKind, argument: Atom | undefined): number | string | undefined {
  return kind === "string" ? text(argument) : integer(argument);
}

export function classifyStringArgument(kind: ArgumentKind, argument: Atom): StringArgumentState {
  if (argument.kind !== "scalar") return invalidStringArgument;

  if (argument.literal === undefined) {
    return argument.type === "any" || argument.type === kind || (kind === "int" && argument.type === "number")
      ? pendingStringArgument
      : invalidStringArgument;
  }

  return readStringArgument(kind, argument) ?? invalidStringArgument;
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

export function runScalarStringCall(
  call: ScalarStringCall,
  args: readonly (Scalar | undefined)[],
  span: Span,
  budget: Budget,
): boolean | string | number | undefined {
  const { name, parameters } = call;
  for (let index = 0; index < parameters.length; index++) {
    budget.consume(span);
    const argument = args[index];
    if (parameters[index] === "string" ? typeof argument !== "string" : !Number.isSafeInteger(argument)) {
      return undefined;
    }
  }

  const [value, second, replacement, count] = args;
  if (typeof value !== "string") return undefined;

  if (call.test !== undefined) return runStringValidator(call.test, value, second, span, budget);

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
  const list = (prefix: readonly Choice[]) => choice({ kind: "list", prefix, rest: undefined, sources });
  const first = args[0];
  const value = text(first);
  const separator = text(args[1]);
  const kind = testName(name);
  if (kind !== undefined && args.length === 1) {
    const argument = readStringArgument(kind === "minRunes" || kind === "maxRunes" ? "int" : "string", args[0]);
    const test = createStringTest(kind, argument);

    return test === undefined ? bottom : choice({ kind: "scalar", type: "string", stringTests: [test], sources });
  }

  const call = scalarStringCall(name);
  if (call !== undefined) {
    if (call.parameters.length !== args.length) return bottom;

    const result = runScalarStringCall(
      call,
      call.parameters.map((parameter, index) => readStringArgument(parameter, args[index])),
      span,
      budget,
    );

    return result === undefined ? bottom : scalar(call.result, result);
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

  if (name !== "Runes" && name !== "Split") {
    fail("unsupported", `Unsupported CUE strings function ${name}`, span);
  }

  if (value === undefined) return bottom;

  budget.consume(span, 1 + Math.ceil(value.length / 32));
  if (name === "Runes") {
    if (args.length !== 1) return bottom;

    const runes: Choice[] = [];
    for (const character of value) {
      budget.consume(span);
      runes.push(scalar("int", present(character.codePointAt(0))));
    }

    return list(runes);
  }

  if (args.length !== 2 || separator === undefined) return bottom;

  const pieces: Choice[] = [];
  if (separator === "") {
    for (const character of value) {
      budget.consume(span);
      pieces.push(scalar("string", character));
    }

    return list(pieces);
  }

  budget.consume(span, stringTestsWork(value, [{ kind: "contains", text: separator }]));
  let start = 0;
  for (let index = value.indexOf(separator); index >= 0; index = value.indexOf(separator, start)) {
    budget.consume(span);
    pieces.push(scalar("string", value.slice(start, index)));
    start = index + separator.length;
  }
  pieces.push(scalar("string", value.slice(start)));

  return list(pieces);
}
