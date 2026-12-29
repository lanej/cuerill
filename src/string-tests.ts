import { isCalendarDate, isTimestamp } from "./calendar.js";
import { parseDuration } from "./duration.js";
import { validJson } from "./json-text.js";
import { validJsonAgainstSchema } from "./json-validation.js";
import type { JsonSchemaTest } from "./json-validation.js";
import { present } from "./ast.js";
import type { Budget } from "./value.js";

export type ContentTest =
  | { readonly kind: "minRunes" | "maxRunes"; readonly count: number }
  | { readonly kind: "prefix" | "suffix" | "contains"; readonly text: string };

export type TimeTest = { readonly kind: "calendarDate" | "timestamp" | "duration" };
export type StringTest = ContentTest | TimeTest | { readonly kind: "validJson" } | JsonSchemaTest;

export function isTimeTest(test: StringTest): test is TimeTest {
  return test.kind === "calendarDate" || test.kind === "timestamp" || test.kind === "duration";
}

export function runeCount(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; count++) {
    const point = value.charCodeAt(index);
    index += point >= 0xd800 && point <= 0xdbff ? 2 : 1;
  }
  return count;
}

export function stringTestsWork(value: string, tests: readonly StringTest[]): number {
  let units = 0;
  for (const test of tests) {
    if (test.kind === "jsonSchema") continue;

    if (test.kind === "calendarDate") {
      units++;
    } else if (test.kind === "duration") {
      units += 1 + value.length;
    } else if (test.kind === "validJson") {
      units += 1 + Math.ceil(value.length / 8);
    } else if (test.kind === "contains") {
      units += 1 + Math.ceil((value.length * test.text.length) / 32);
    } else {
      const size = "text" in test ? Math.min(value.length, test.text.length) : value.length;
      units += 1 + Math.ceil(size / 32);
    }
  }
  return units;
}

export function matchesStringTests(value: string, tests: readonly StringTest[], budget?: Budget): boolean {
  let runes: number | undefined;
  for (const test of tests) {
    if ("count" in test) {
      runes ??= runeCount(value);
      if (test.kind === "minRunes" ? runes < test.count : runes > test.count) {
        return false;
      }
    } else if (test.kind === "duration") {
      if (parseDuration(value) === undefined) return false;
    } else if (isTimeTest(test)) {
      if (!(test.kind === "calendarDate" ? isCalendarDate(value) : isTimestamp(value))) return false;
    } else if (test.kind === "validJson") {
      if (!validJson(value)) return false;
    } else if (test.kind === "jsonSchema") {
      if (!validJsonAgainstSchema(value, test, present(budget))) return false;
    } else if (test.kind === "contains") {
      if (!value.includes(test.text)) return false;
    } else if (test.kind === "prefix") {
      if (!value.startsWith(test.text)) return false;
    } else if (!value.endsWith(test.text)) {
      return false;
    }
  }

  return true;
}

export function sameStringTests(
  a: readonly StringTest[] | undefined,
  b: readonly StringTest[] | undefined,
  spend: (units: number) => void = () => {},
): boolean {
  return (
    a === b ||
    (a?.length === b?.length &&
      (a?.every((test, index) => {
        const other = b?.[index];
        spend(1 + ("text" in test ? Math.ceil(test.text.length / 32) : 0));

        if (other?.kind !== test.kind) return false;

        if (test.kind === "jsonSchema") {
          return (
            other.kind === "jsonSchema" &&
            test.schema === other.schema &&
            test.deferred === other.deferred &&
            test.needsBranchCheck === other.needsBranchCheck
          );
        }

        if ("count" in test) return "count" in other && test.count === other.count;

        if ("text" in test) return "text" in other && test.text === other.text;

        return true;
      }) ??
        true))
  );
}
