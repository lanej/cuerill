import { fail } from "./ast.js";
import type { Span } from "./ast.js";
import { builtinOperand } from "./builtins.js";
import { formatDuration, parseDuration } from "./duration.js";
import { packInteger } from "./numeric.js";
import { matchesStringTests, stringTestsWork } from "./string-tests.js";
import type { StringTest } from "./string-tests.js";
import { choice, joinSources } from "./value.js";
import type { Budget, Choice } from "./value.js";

const layouts = {
  RFC3339Date: "2006-01-02",
  RFC3339: "2006-01-02T15:04:05Z07:00",
  RFC3339Nano: "2006-01-02T15:04:05.999999999Z07:00",
} as const;

export function timeMember(name: string, span: Span, budget: Budget): Choice {
  switch (name) {
    case "RFC3339Date":
    case "RFC3339":
    case "RFC3339Nano":
      return choice({ kind: "scalar", type: "string", literal: layouts[name], sources: [span] });
    case "Time":
    case "Duration":
      return callTime(name, [], span, budget);
    default:
      return fail("unsupported", `Unsupported CUE time member ${name}`, span);
  }
}

export function callTime(name: string, args: readonly Choice[], span: Span, budget: Budget): Choice {
  let sources: readonly Span[] = [span];
  const operands = args.map((argument) => {
    budget.consume(span);
    sources = joinSources(sources, argument.sources);
    return builtinOperand(argument, budget, span);
  });
  const text = (index: number): string | undefined => {
    const atom = operands.at(index);
    return atom?.kind === "scalar" && typeof atom.literal === "string" ? atom.literal : undefined;
  };

  const bottom: Choice = { branches: [], sources };
  if (name === "ParseDuration") {
    const value = text(0);
    if (args.length !== 1 || value === undefined) return bottom;

    budget.consume(span, 1 + value.length);
    const nanos = parseDuration(value);
    return nanos === undefined ? bottom : choice({ kind: "scalar", type: "int", literal: packInteger(nanos), sources });
  }

  if (name === "FormatDuration") {
    const operand = operands[0];
    if (args.length !== 1 || operand?.kind !== "scalar" || operand.type !== "int") return bottom;

    const value = operand.literal;
    if (typeof value !== "number" && typeof value !== "bigint") return bottom;

    const formatted = formatDuration(BigInt(value));
    return formatted === undefined ? bottom : choice({ kind: "scalar", type: "string", literal: formatted, sources });
  }

  const unaryValidator = name === "Time" || name === "Duration";
  let test: StringTest;
  if (unaryValidator) {
    if (args.length > 1) return bottom;

    test = { kind: name === "Time" ? "timestamp" : "duration" };
  } else if (name === "Format") {
    if (args.length < 1 || args.length > 2) return bottom;

    const layout = text(-1);
    if (layout === undefined) {
      if (args.length === 1 && (args[0]?.branches.length ?? 0) > 0) {
        return fail("unsupported", "A partial CUE time.Format validator requires a concrete string layout", span);
      }

      return bottom;
    }

    budget.consume(span, 1 + Math.ceil(layout.length / 32));
    if (layout === layouts.RFC3339Date) {
      test = { kind: "calendarDate" };
    } else if (layout === layouts.RFC3339 || layout === layouts.RFC3339Nano) {
      test = { kind: "timestamp" };
    } else {
      return fail("unsupported", "Unsupported CUE time.Format layout", span);
    }
  } else {
    return fail("unsupported", `Unsupported CUE time function ${name}`, span);
  }

  const tests = [test];
  if (args.length === (unaryValidator ? 0 : 1)) {
    return choice({ kind: "scalar", type: "string", stringTests: tests, sources });
  }

  const value = text(0);
  if (value === undefined) return bottom;

  budget.consume(span, stringTestsWork(value, tests));

  // The CUE builtin signals a conflict for an invalid value in call form.
  return matchesStringTests(value, tests) ? choice({ kind: "scalar", type: "bool", literal: true, sources }) : bottom;
}
