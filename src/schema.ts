import { CueBytes } from "./bytes.js";
import { hasCapturedDefinitions } from "./deferred.js";
import { isExtendedNumber } from "./numeric.js";
import { fail, limits, present } from "./ast.js";
import { concreteOperand } from "./concrete.js";
import type { Concrete } from "./concrete.js";
import type { Json } from "./evaluate.js";
import {
  escapePatternLiteral,
  labelPatternSource,
  labelRegexWork,
  labelSteps,
  portableLabel,
  testLabel,
} from "./label.js";
import type { LabelMatcher } from "./label.js";
import type { ListMatch } from "./list-match.js";
import { listLengthRange } from "./list-length.js";
import {
  authoredStringOrder,
  fixedStringOrder,
  permanentStringConflict,
  sortedListElements,
} from "./string-list-order.js";
import { isTimeTest } from "./string-tests.js";
import { Budget, choice as singleChoice, invalidDefinition, missingHiddenRequirement, recursiveBody } from "./value.js";
import type { Atom, Choice, RecursiveDefinition } from "./value.js";

type Schema = boolean | { [key: string]: Json };
const jsonValue = { $ref: "#/$defs/JsonValue" };
const numberRange = { minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER };
const unicode = { not: { pattern: "[\\uD800-\\uDFFF]" } };
const stringSchema = { type: "string", ...unicode };

/** Project the external JSON shape validator, not CUE's completion semantics. */
export function generateSchema(value: Choice, prepare: (value: Choice) => Choice): { [key: string]: Json } {
  const budget = new Budget();
  const recursiveNames = new Map<RecursiveDefinition, string>();
  const recursiveSchemas: Record<string, Schema> = {};
  const recursiveBodies: { name: string; value: Choice }[] = [];
  let size = 0;

  function spend(amount: number, depth: number): void {
    budget.remaining--;
    size += amount;
    if (budget.remaining < 0 || depth > limits.depth || size > limits.source) {
      fail("limit", "JSON Schema generation limit exceeded", present(value.sources[0]));
    }
  }

  function constant(value: Concrete, depth: number): Json | undefined {
    spend(12, depth);
    if (value.kind === "scalar") {
      if (isExtendedNumber(value.literal) || value.literal instanceof CueBytes) return undefined;

      if (value.type === "float" && typeof value.literal === "number" && Number.isInteger(value.literal)) {
        return undefined;
      }

      return value.literal;
    }

    if (value.kind === "list") {
      const items: Json[] = [];
      for (const item of value.items) {
        const entry = constant(item, depth + 1);
        if (entry === undefined) return undefined;

        items.push(entry);
      }

      return items;
    }

    const fields: [string, Json][] = [];
    for (const [name, field] of value.fields) {
      const entry = constant(field, depth + 1);
      if (entry === undefined) return undefined;

      fields.push([name, entry]);
    }

    return Object.fromEntries(fields);
  }

  function choice(input: Choice, depth: number): Schema {
    spend(24, depth);
    if (input.branches.length === 0) return false;

    const branches = input.branches.map((branch) => atom(branch, depth));
    if (branches.length === 1) return present(branches[0]);

    return { anyOf: branches };
  }

  function matchCount(rule: ListMatch, depth: number): Schema {
    if (rule.item.branches.some((branch) => branch.kind !== "scalar")) {
      fail(
        "unsupported",
        "JSON Schema export does not represent structural list.MatchN matchers",
        present(rule.item.sources[0]),
      );
    }

    const contains = choice(rule.item, depth + 1);
    const ranges: Schema[] = [];
    for (const count of rule.count.branches) {
      spend(32, depth);
      if (count.kind !== "scalar" || (count.type !== "any" && count.type !== "number" && count.type !== "int")) {
        continue;
      }

      const { lower, upper, literal } = count;
      if (literal instanceof CueBytes || isExtendedNumber(literal) || isExtendedNumber(lower?.value) || isExtendedNumber(upper?.value)) {
        fail("unsupported", "JSON Schema export cannot represent an exact CUE number outside the JavaScript range", present(count.sources[0]));
      }

      let minimum = 0;
      let maximum = Infinity;
      if (typeof literal === "number") {
        minimum = literal;
        maximum = literal;
      } else {
        if (lower !== undefined) {
          minimum = Math.max(0, lower.inclusive ? Math.ceil(lower.value) : Math.floor(lower.value) + 1);
        }

        if (upper !== undefined) {
          maximum = upper.inclusive ? Math.floor(upper.value) : Math.ceil(upper.value) - 1;
        }
      }

      if (minimum < 0 || maximum < minimum) continue;

      if (minimum === 0 && maximum === Infinity) return true;

      ranges.push({
        type: "array",
        contains,
        minContains: minimum,
        ...(maximum === Infinity ? {} : { maxContains: maximum }),
      });
    }

    if (ranges.length === 0) return false;

    return ranges.length === 1 ? present(ranges[0]) : { anyOf: ranges };
  }

  function portablePattern(matcher: LabelMatcher): string {
    if (!portableLabel(matcher)) {
      fail(
        "unsupported",
        "JSON Schema cannot portably execute this bounded RE2 label pattern",
        present(value.sources[0]),
      );
    }

    return labelPatternSource(matcher);
  }

  function unnamedPattern(matcher: LabelMatcher, named: ReadonlySet<string>, depth: number): string | undefined {
    const source = portablePattern(matcher);
    if (matcher.kind === "literal") {
      return named.has(matcher.text) ? undefined : source;
    }

    const exclusions: string[] = [];
    let size = 0;
    for (const name of named) {
      budget.consume(
        present(value.sources[0]),
        labelSteps(matcher) * (1 + Math.ceil(name.length / 32)) + labelRegexWork(matcher, name),
      );
      if (testLabel(matcher, name)) {
        const escaped = escapePatternLiteral(name);
        size += escaped.length + 1;
        if (size > 8192) {
          fail("limit", "JSON Schema label exclusions exceed 8192 code units", present(value.sources[0]));
        }

        exclusions.push(escaped);
      }
    }

    if (exclusions.length === 0) {
      return source;
    }

    const search = source.startsWith("^") ? "" : "[\\s\\S]*?";
    const pattern = "^(?!(?:" + exclusions.join("|") + ")$)" + search + "(?:" + source + ")";
    spend(pattern.length, depth);

    return pattern;
  }

  function atom(input: Atom, depth: number): Schema {
    spend(64, depth);
    switch (input.kind) {
      case "recursive": {
        let name = recursiveNames.get(input.definition);
        if (name === undefined) {
          name = `Recursive${String(recursiveNames.size + 1)}`;
          recursiveNames.set(input.definition, name);
          recursiveBodies.push({ name, value: recursiveBody(input) });
        }

        return { $ref: `#/$defs/${name}` };
      }
      case "scalar": {
        if (input.labelTerms !== undefined) {
          fail("unsupported", "JSON Schema cannot express a live CUE label binding", present(input.sources[0]));
        }

        if (input.type === "any") return jsonValue;

        const { lower, upper, literal } = input;
        if (input.type === "bytes" || literal instanceof CueBytes) {
          fail("unsupported", "JSON Schema cannot describe JavaScript byte data", present(input.sources[0]));
        }

        if (isExtendedNumber(literal) || isExtendedNumber(lower?.value) || isExtendedNumber(upper?.value)) {
          fail("unsupported", "JSON Schema export cannot represent an exact CUE number outside the JavaScript range", present(input.sources[0]));
        }

        let type: string = input.type;
        if (input.type === "bool") type = "boolean";

        if (input.type === "int") type = "integer";

        if (input.type === "float") type = "number";

        const result: { [key: string]: Json } = { type };
        if (type === "number" || type === "integer") {
          Object.assign(result, numberRange);
          if (input.type === "float") result["not"] = { type: "integer" };

          if (lower && lower.value >= numberRange.minimum) {
            result[lower.inclusive ? "minimum" : "exclusiveMinimum"] = lower.value;
          }

          if (upper && upper.value <= numberRange.maximum) {
            result[upper.inclusive ? "maximum" : "exclusiveMaximum"] = upper.value;
          }
        }

        if (type === "string") {
          if ((input.stringLower || input.stringUpper) && !("literal" in input)) {
            fail(
              "unsupported",
              "JSON Schema export does not support CUE string ordering bounds",
              present(input.sources[0]),
            );
          }

          Object.assign(result, unicode);
        }

        if (literal !== undefined) {
          spend(JSON.stringify(literal).length, depth);
          result["const"] = literal;
        }

        const patterns: ({ pattern: string } | { not: { pattern: string } })[] = [];
        for (const regex of input.regex ?? []) {
          if (regex.expression.portable === false) {
            fail(
              "unsupported",
              "JSON Schema cannot portably execute this bounded RE2 expression",
              present(input.sources[0]),
            );
          }

          spend(regex.expression.source.length, depth);
          const pattern = { pattern: regex.expression.source };
          patterns.push(regex.negated === true ? { not: pattern } : pattern);
        }

        let minimum = 0;
        let maximum: number | undefined;
        for (const test of input.stringTests ?? []) {
          if (test.kind === "validJson" || test.kind === "jsonSchema") {
            spend(1, depth);
            if (!("literal" in input)) {
              fail("unsupported", "JSON Schema export does not support CUE JSON text validation", present(input.sources[0]));
            }

            continue;
          }

          if (isTimeTest(test)) {
            spend(1, depth);
            if (!("literal" in input)) {
              fail("unsupported", "JSON Schema export does not support CUE time validation", present(input.sources[0]));
            }

            continue;
          }

          if ("count" in test) {
            spend(1, depth);
            if (test.kind === "minRunes") {
              minimum = Math.max(minimum, test.count);
            } else {
              maximum = maximum === undefined ? test.count : Math.min(maximum, test.count);
            }
          } else {
            spend(test.text.length * 2 + 10, depth);
            let pattern = escapePatternLiteral(test.text);

            if (test.kind === "prefix") {
              pattern = "^" + pattern;
            } else if (test.kind === "suffix") {
              pattern += "(?![\\s\\S])";
            }

            patterns.push({ pattern });
          }
        }

        if (maximum !== undefined && maximum < minimum) return false;

        if (minimum > 0) result["minLength"] = minimum;

        if (maximum !== undefined) result["maxLength"] = maximum;

        if (patterns.length > 0) result["allOf"] = patterns;

        return result;
      }
      case "struct": {
        if (missingHiddenRequirement(input, budget) || invalidDefinition(input, budget, depth)) return false;

        if (hasCapturedDefinitions(input)) {
          fail("unsupported", "JSON Schema cannot express live CUE definition captures", present(input.sources[0]));
        }

        const fields = [...input.fields].sort(([a], [b]) => {
          if (a < b) return -1;

          if (a > b) return 1;

          return 0;
        });
        const required: string[] = [];
        const entries = fields.map(([key, field]) => {
          spend(key.length * 2, depth);
          const reference = field.references?.[0];
          if (reference) fail("unsupported", "JSON Schema cannot express live CUE field references", reference.span);

          if (field.presence !== "optional") required.push(key);

          return [key, choice(field.value, depth + 1)] as const;
        });
        let additionalProperties: Schema = input.closed ? false : jsonValue;
        if (input.pattern) additionalProperties = choice(input.pattern, depth + 1);

        // Some validators skip __proto__ inside properties. An exact-name
        // pattern applies its authored constraint without matching a suffix.
        const prototype = entries.find(([key]) => key === "__proto__")?.[1];
        const properties = Object.fromEntries(
          prototype === undefined ? entries : entries.filter(([key]) => key !== "__proto__"),
        );

        if (input.labelRules) {
          const labelRestrictions = (input.labelClosures ?? []).map(({ fields, matchers }): Schema => {
            const names = [...fields.keys()].sort();
            const alternatives: Schema[] = matchers.map((matcher) => {
              const source = portablePattern(matcher);
              spend(source.length, depth);

              return { pattern: source };
            });
            if (names.length > 0) {
              for (const name of names) spend(JSON.stringify(name).length, depth);
              alternatives.push({ enum: names });
            }

            return alternatives.length > 0 ? { anyOf: alternatives } : false;
          });
          const names = new Set(fields.map(([name]) => name));
          const rules: Schema[] = [];
          for (const { matcher, value: rule } of input.labelRules) {
            const source = unnamedPattern(matcher, names, depth);
            if (source !== undefined) {
              spend(source.length, depth);
              rules.push({ patternProperties: { [source]: choice(rule, depth + 1) } });
            }
          }

          // Named values already include the applicable pattern constraints.
          // Restrict the universal fallback to other keys, just as compile() does.
          if (input.pattern) {
            rules.push({
              properties: Object.fromEntries(Object.keys(properties).map((key) => [key, true])),
              ...(prototype === undefined ? {} : { patternProperties: { "^__proto__$(?![\\s\\S])": true } }),
              additionalProperties,
            });
          }

          return {
            type: "object",
            propertyNames: labelRestrictions.length > 0 ? { ...stringSchema, allOf: labelRestrictions } : stringSchema,
            properties,
            ...(prototype === undefined ? {} : { patternProperties: { "^__proto__$(?![\\s\\S])": prototype } }),
            ...(required.length > 0 ? { required } : {}),
            additionalProperties: jsonValue,
            ...(rules.length > 0 ? { allOf: rules } : {}),
          };
        }

        return {
          type: "object",
          propertyNames: stringSchema,
          properties,
          ...(prototype === undefined ? {} : { patternProperties: { "^__proto__$(?![\\s\\S])": prototype } }),
          ...(required.length > 0 ? { required } : {}),
          additionalProperties,
        };
      }
      case "list": {
        const [minimum, maximum] = listLengthRange(input);
        if (minimum > maximum) return false;

        let elements = input;
        if (input.sortedStrings === true) {
          const span = present(input.sources[0]);
          const order = authoredStringOrder(input, (units) => {
            budget.consume(span, units);
            return true;
          });
          if (permanentStringConflict(input, order)) return false;

          if (maximum > 1 && (!fixedStringOrder(input) || order.kind !== "sorted")) {
            fail("unsupported", "JSON Schema cannot express the CUE string ordering constraint", span);
          }

          elements = { ...input, ...sortedListElements(input, budget) };
        }

        const members: { contains: Schema }[] = [];
        if (input.contains !== undefined) {
          const span = present(input.sources[0]);
          for (const needle of input.contains) {
            if (!needle.concrete) return false;

            const target = concreteOperand(singleChoice(needle.atom), budget, span);
            const entry = target === undefined ? undefined : constant(target, depth + 1);
            if (entry === undefined) return false;

            members.push({ contains: { const: entry } });
          }
        }

        const counts = input.matches?.map((rule) => matchCount(rule, depth + 1)) ?? [];

        return {
          type: "array",
          ...(members.length === 1 ? present(members[0]) : {}),
          ...(members.length > 1 || counts.length > 0
            ? { allOf: [...(members.length > 1 ? members : []), ...counts] }
            : {}),
          minItems: minimum,
          ...(input.uniqueItems === true ? { uniqueItems: true } : {}),
          ...(input.rest !== undefined && Number.isFinite(maximum) ? { maxItems: maximum } : {}),
          ...(elements.prefix.length > 0
            ? { prefixItems: elements.prefix.map((item) => choice(item, depth + 1)) }
            : {}),
          items: elements.rest ? choice(elements.rest, depth + 1) : false,
        };
      }
    }
  }

  const root = choice(prepare(value), 0);
  for (const body of recursiveBodies) recursiveSchemas[body.name] = choice(prepare(body.value), 0);

  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $defs: {
      ...recursiveSchemas,
      JsonValue: {
        anyOf: [
          { type: "null" },
          { type: "boolean" },
          { type: "number", ...numberRange },
          stringSchema,
          { type: "array", items: jsonValue },
          { type: "object", propertyNames: stringSchema, additionalProperties: jsonValue },
        ],
      },
    },
    ...(typeof root === "boolean" ? { allOf: [root] } : root),
  };
  if (JSON.stringify(schema).length > limits.source) {
    fail("limit", "JSON Schema generation output limit exceeded", present(value.sources[0]));
  }

  return schema;
}
