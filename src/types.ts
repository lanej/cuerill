import { hasCapturedDefinitions } from "./deferred.js";
import { isExtendedNumber } from "./numeric.js";
import { listLengthRange } from "./list-length.js";
import { fail, limits, present } from "./ast.js";
import type { Span } from "./ast.js";
import {
  authoredStringOrder,
  fixedStringOrder,
  permanentStringConflict,
  sortedListElements,
} from "./string-list-order.js";
import { isTimeTest } from "./string-tests.js";
import type { TimeTest } from "./string-tests.js";
import {
  Budget,
  invalidDefinition,
  isBoundReference,
  isComputationReference,
  missingHiddenRequirement,
  recursiveBody,
  viable,
} from "./value.js";
import type { Choice, FieldValue } from "./value.js";

export interface TypeOptions {
  /** Add optional never properties to closed variants that forbid a known union key. */
  readonly normalizeUnions?: boolean;
}

interface TypeSelection {
  readonly name: string;
  readonly span: Span;
  readonly value: Choice;
}

export interface TypeOutput {
  readonly declaration: string;
  readonly runtimeOnly: readonly string[];
}

// ECMAScript module keywords and TypeScript names forbidden for type aliases.
const reservedTypeNames = new Set([
  "any",
  "as",
  "await",
  "bigint",
  "boolean",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "never",
  "new",
  "null",
  "number",
  "object",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "string",
  "super",
  "switch",
  "symbol",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "unknown",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

// TypeScript includes these Object members in ordinary object types.
const inheritedObjectKeys = new Set([
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
]);

function compare(a: string, b: string): number {
  if (a < b) {
    return -1;
  }

  if (a > b) {
    return 1;
  }

  return 0;
}

export function generate(
  selections: readonly TypeSelection[],
  prepare: (value: Choice) => Choice,
  options?: TypeOptions,
): TypeOutput {
  const runtimeOnly = new Set<string>();
  const budget = new Budget();
  const aliasNames = new Set<string>();
  const selectedNames = new Map<Choice, string>();
  const recursiveAliases: { readonly name: string; readonly body: Choice }[] = [];
  let outputLength = 0;

  function consume(choice: Choice, depth: number): void {
    if (--budget.remaining < 0 || depth > limits.depth || outputLength > limits.source) {
      fail("limit", "Type generation work limit exceeded", present(choice.sources[0]));
    }
  }

  function noteFieldReferences(field: FieldValue, depth: number): void {
    for (const reference of field.references ?? []) {
      consume(field.value, depth);
      if (reference.operation === "stringList") {
        runtimeOnly.add("string list equality");
      } else if (reference.operation === "listValidator") {
        runtimeOnly.add(reference.plan.operator === "Contains" ? "required list members" : "list length bounds");
      } else if (reference.operation === "listSlice") {
        runtimeOnly.add("list slice equality");
      } else if (reference.operation === "jsonMarshal") {
        runtimeOnly.add("marshaled JSON equality");
      } else if (reference.operation === "jsonDecode") {
        runtimeOnly.add("decoded JSON unification");
      } else if (reference.operation === "scalarCall" && reference.plan.validator !== undefined) {
        runtimeOnly.add("computed string constraints");
      } else if (reference.operation === "scalarChoice") {
        runtimeOnly.add("layered field choice");
      } else if (reference.operation === "comprehension") {
        runtimeOnly.add("comprehension expansion");
      } else if (isComputationReference(reference)) {
        runtimeOnly.add(
          reference.operation === "arithmetic" && reference.bound !== undefined
            ? "computed field bounds"
            : "computed field equality",
        );
      }

      if (reference.operation === "length") runtimeOnly.add("field length equality");

      if (reference.operation === undefined) {
        runtimeOnly.add(reference.copiesStruct === true ? "composite field unification" : "field alias equality");
      }

      if (!isBoundReference(reference) || reference.valueType === undefined) continue;

      runtimeOnly.add(reference.valueType === "number" ? "cross-field numeric bounds" : "cross-field string bounds");
    }
  }

  function noteTimeTest(test: TimeTest): void {
    const label = test.kind === "calendarDate" ? "calendar date" : test.kind;
    runtimeOnly.add(label + " validation");
  }

  const inspectedPatterns = new WeakSet<Choice>();
  function notePatternBounds(value: Choice, depth: number): void {
    consume(value, depth);
    if (inspectedPatterns.has(value)) return;

    inspectedPatterns.add(value);
    for (const atom of value.branches) {
      consume(value, depth);
      if (atom.kind === "struct") {
        for (const field of atom.fields.values()) {
          noteFieldReferences(field, depth);
          notePatternBounds(field.value, depth + 1);
        }
        if (atom.pattern) notePatternBounds(atom.pattern, depth + 1);

        for (const rule of atom.labelRules ?? []) notePatternBounds(rule.value, depth + 1);
      } else if (atom.kind === "scalar") {
        if (atom.labelTerms !== undefined) runtimeOnly.add("field label equality");

        if (atom.stringLower || atom.stringUpper) runtimeOnly.add("string ordering bounds");

        for (const test of atom.stringTests ?? []) {
          consume(value, depth);
          if (isTimeTest(test)) noteTimeTest(test);
          if (test.kind === "validJson") runtimeOnly.add("JSON text validity");
          if (test.kind === "jsonSchema") runtimeOnly.add("JSON text schema validation");
        }
      } else if (atom.kind === "list") {
        for (const item of atom.prefix) notePatternBounds(item, depth + 1);
        if (atom.rest) notePatternBounds(atom.rest, depth + 1);
      }
    }
  }

  function unionFields(choice: Choice, depth: number): ReadonlySet<string> | undefined {
    if (options?.normalizeUnions !== true || choice.branches.length < 2) {
      return undefined;
    }

    const names = new Set<string>();
    for (const atom of choice.branches) {
      if (atom.kind !== "struct" || !atom.closed || atom.pattern || atom.labelRules) {
        return undefined;
      }

      for (const key of atom.fields.keys()) {
        consume(choice, depth);
        names.add(key);
      }
    }
    return names;
  }

  function render(choice: Choice, depth: number): string {
    consume(choice, depth);
    const names = unionFields(choice, depth);
    if (choice.defaults) {
      runtimeOnly.add("default selection");
    }

    const types = choice.branches.map((atom) => {
      switch (atom.kind) {
        case "recursive": {
          const body = recursiveBody(atom);
          const existing = selectedNames.get(body);
          if (existing !== undefined) return existing;

          const label = atom.definition.name.slice(atom.definition.name.startsWith("_#") ? 2 : 1);
          const base = reservedTypeNames.has(label) ? `$${label}` : label;
          let name = base;
          for (let suffix = 2; aliasNames.has(name); suffix++) {
            consume(choice, depth);
            name = `${base}${String(suffix)}`;
          }

          aliasNames.add(name);
          selectedNames.set(body, name);
          recursiveAliases.push({ name, body });
          return name;
        }
        case "scalar":
          if (atom.labelTerms !== undefined) runtimeOnly.add("field label equality");

          if (atom.type === "bytes") {
            if (atom.literal !== undefined) runtimeOnly.add("byte literal");
            if (atom.stringLower || atom.stringUpper) runtimeOnly.add("byte ordering bounds");

            return "Uint8Array";
          }

          if (atom.type === "float") {
            runtimeOnly.add("CUE float kind");
          }

          if ("literal" in atom) {
            if (isExtendedNumber(atom.literal)) {
              runtimeOnly.add("literals outside the exact JavaScript numeric representation");
              return "never";
            }

            return JSON.stringify(atom.literal);
          }

          if (atom.regex) {
            runtimeOnly.add("regular expressions");
          }

          for (const test of atom.stringTests ?? []) {
            if (isTimeTest(test)) {
              consume(choice, depth);
              noteTimeTest(test);
            } else if (test.kind === "validJson") {
              runtimeOnly.add("JSON text validity");
            } else if (test.kind === "jsonSchema") {
              runtimeOnly.add("JSON text schema validation");
            } else {
              runtimeOnly.add("count" in test ? "string rune bounds" : "string content constraints");
            }
          }

          if (atom.stringLower || atom.stringUpper) runtimeOnly.add("string ordering bounds");

          if (atom.lower || atom.upper) {
            runtimeOnly.add("numeric bounds");
          }

          if (atom.type === "int") {
            runtimeOnly.add("integer and safe range");
          }

          if (atom.type === "int" || atom.type === "float" || atom.type === "number") {
            return "number";
          }

          if (atom.type === "any") {
            return "unknown";
          }

          if (atom.type === "bool") {
            return "boolean";
          }

          return atom.type;
        case "struct": {
          if (missingHiddenRequirement(atom, budget) || invalidDefinition(atom, budget, depth)) return "never";

          if (hasCapturedDefinitions(atom)) runtimeOnly.add("live definition captures");

          if (atom.closed) {
            runtimeOnly.add("exact object keys");
          }

          const fields = [...(names ?? atom.fields.keys())].sort(compare);
          const parts: string[] = [];
          for (const key of fields) {
            const field = atom.fields.get(key);
            if (!field) {
              if (inheritedObjectKeys.has(key)) {
                continue;
              }

              const forbidden = `${JSON.stringify(key)}?: never`;
              outputLength += forbidden.length;
              consume(choice, depth);
              parts.push(forbidden);
              continue;
            }

            if (
              field.presence === "optional" &&
              inheritedObjectKeys.has(key) &&
              !field.value.branches.some((branch) => viable(branch, budget, depth + 1))
            ) {
              runtimeOnly.add("forbidden own Object members");
              continue;
            }

            noteFieldReferences(field, depth);

            const type = render(field.value, depth + 1);
            parts.push(`${JSON.stringify(key)}${field.presence === "optional" ? "?" : ""}: ${type}`);
          }
          const indexes = atom.pattern ? [atom.pattern] : [];
          for (const rule of atom.labelRules ?? []) {
            if (rule.matcher.kind === "all") {
              indexes.push(rule.value);
            } else {
              runtimeOnly.add("selective field patterns");
              notePatternBounds(rule.value, depth + 1);
            }
          }

          if (indexes.length > 0) {
            const types = indexes.map((index) => `{ [key: string]: ${render(index, depth + 1)} }`);
            if (parts.length > 0) types.unshift(`{ ${parts.join("; ")} }`);

            return types.join(" & ");
          }

          if (!atom.closed || atom.labelRules) {
            parts.push("[key: string]: unknown");
          }

          return parts.length > 0 ? `{ ${parts.join("; ")} }` : "{ [key: string]: never }";
        }
        case "list": {
          const [minimum, maximum] = listLengthRange(atom);
          if (minimum > maximum) return "never";

          if (minimum > atom.prefix.length || (atom.rest !== undefined && Number.isFinite(maximum))) {
            runtimeOnly.add("list length bounds");
          }

          if (atom.sortedStrings === true) {
            const span = present(atom.sources[0]);
            const order = authoredStringOrder(atom, (units) => {
              budget.consume(span, units);
              return true;
            });
            if (permanentStringConflict(atom, order)) return "never";

            if (maximum > 1 && !fixedStringOrder(atom)) runtimeOnly.add("sorted string items");
          }

          if (atom.uniqueItems === true) runtimeOnly.add("unique list items");

          if (atom.contains !== undefined) runtimeOnly.add("required list members");

          if (atom.matches !== undefined) runtimeOnly.add("list schema match counts");

          const elements = atom.sortedStrings === true ? sortedListElements(atom, budget) : atom;
          const prefix = elements.prefix.map((item) => render(item, depth + 1));
          if (elements.rest) {
            prefix.push(`...(${render(elements.rest, depth + 1)})[]`);
          }

          return `[${prefix.join(", ")}]`;
        }
      }
    });
    const type = types.length > 0 ? [...new Set(types)].sort().join(" | ") : "never";
    outputLength += type.length;
    return type;
  }

  // CUE selection names cannot contain $, so reserved names get a collision-free prefix.
  const aliases = selections.map((selection) => ({
    ...selection,
    name: reservedTypeNames.has(selection.name) ? `$${selection.name}` : selection.name,
  }));
  aliases.sort((a, b) => compare(a.name, b.name));
  for (const { name, span, value } of aliases) {
    if (aliasNames.has(name)) {
      fail("unsupported", `Duplicate generated type ${name}`, span);
    }

    aliasNames.add(name);
    if (!selectedNames.has(value)) selectedNames.set(value, name);
  }

  const declarations: string[] = [];
  const append = (prefix: string, body: Choice, span: Span) => {
    outputLength += prefix.length + 2;
    if (outputLength > limits.source) {
      fail("limit", "Type generation output limit exceeded", span);
    }

    const type = render(body, 0);
    if (outputLength > limits.source) {
      fail("limit", "Type generation output limit exceeded", span);
    }

    declarations.push(`${prefix}${type};\n`);
  };
  for (const { name, span, value } of aliases) {
    append(`export type ${name} = `, prepare(value), span);
  }
  for (const { name, body } of recursiveAliases) {
    append(`type ${name} = `, prepare(body), present(body.sources[0]));
  }
  return { declaration: declarations.join(""), runtimeOnly: [...runtimeOnly].sort() };
}
