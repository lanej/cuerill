import { fail, limits, present } from "./ast.js";
import type { Json } from "./evaluate.js";
import type { Atom, Choice } from "./value.js";

type Schema = boolean | { [key: string]: Json };
const jsonValue = { $ref: "#/$defs/JsonValue" };
const numberRange = { minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER };
const unicode = { not: { pattern: "[\\uD800-\\uDFFF]" } };
const stringSchema = { type: "string", ...unicode };

/** Project the external JSON shape validator, not CUE's completion semantics. */
export function generateSchema(value: Choice): { [key: string]: Json } {
  let remaining: number = limits.work;
  let size = 0;
  function spend(amount: number, depth: number): void {
    remaining--;
    size += amount;
    if (remaining < 0 || depth > limits.depth || size > limits.source) {
      fail("limit", "JSON Schema generation limit exceeded", present(value.sources[0]));
    }
  }

  function choice(input: Choice, depth: number): Schema {
    spend(24, depth);
    if (input.branches.length === 0) return false;
    const branches = input.branches.map(branch => atom(branch, depth));
    if (branches.length === 1) return present(branches[0]);
    return { anyOf: branches };
  }

  function atom(input: Atom, depth: number): Schema {
    spend(64, depth);
    switch (input.kind) {
      case "scalar": {
        if (input.type === "any") return jsonValue;
        const type = input.type === "bool" ? "boolean"
          : input.type === "int" ? "integer"
          : input.type === "float" ? "number" : input.type;
        const result: { [key: string]: Json } = { type };
        if (type === "number" || type === "integer") {
          Object.assign(result, numberRange);
          if (input.type === "float") result.not = { type: "integer" };
          if (input.lower) {
            if (input.lower.value >= numberRange.minimum) {
              result[input.lower.inclusive ? "minimum" : "exclusiveMinimum"] = input.lower.value;
            }
          }
          if (input.upper) {
            if (input.upper.value <= numberRange.maximum) {
              result[input.upper.inclusive ? "maximum" : "exclusiveMaximum"] = input.upper.value;
            }
          }
        }
        if (type === "string") Object.assign(result, unicode);
        if ("literal" in input && input.literal !== undefined) {
          spend(JSON.stringify(input.literal).length, depth);
          result.const = input.literal;
        }
        if (input.regex?.length) {
          result.allOf = input.regex.map(regex => {
            spend(regex.expression.source.length, depth);
            return { pattern: regex.expression.source };
          });
        }
        return result;
      }
      case "struct": {
        const properties: { [key: string]: Json } = Object.create(null);
        const required: string[] = [];
        for (const [key, field] of [...input.fields].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
          spend(key.length * 2, depth);
          properties[key] = choice(field.value, depth + 1);
          if (field.presence !== "optional") required.push(key);
        }
        return {
          type: "object",
          propertyNames: stringSchema,
          properties,
          ...(required.length ? { required } : {}),
          additionalProperties: input.pattern ? choice(input.pattern, depth + 1) : input.closed ? false : jsonValue,
        };
      }
      case "list":
        return {
          type: "array",
          minItems: input.prefix.length,
          ...(input.prefix.length ? { prefixItems: input.prefix.map(item => choice(item, depth + 1)) } : {}),
          items: input.rest ? choice(input.rest, depth + 1) : false,
        };
    }
  }

  const root = choice(value, 0);
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $defs: {
      JsonValue: {
        anyOf: [
          { type: "null" }, { type: "boolean" }, { type: "number", ...numberRange }, stringSchema,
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
