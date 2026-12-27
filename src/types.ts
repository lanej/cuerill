import { fail, limits, present } from "./ast.js";
import type { Choice } from "./value.js";

export interface TypeOutput {
  readonly declaration: string;
  readonly runtimeOnly: readonly string[];
}

function compare(a: string, b: string): number {
  if (a < b) {
    return -1;
  }

  if (a > b) {
    return 1;
  }

  return 0;
}

export function generate(value: Choice, name: string): TypeOutput {
  const runtimeOnly = new Set<string>();
  let remaining: number = limits.work;
  let outputLength = 0;

  function render(choice: Choice, depth: number): string {
    if (--remaining < 0 || depth > limits.depth || outputLength > limits.source) {
      fail("limit", "Type generation work limit exceeded", present(choice.sources[0]));
    }

    if (choice.defaults) {
      runtimeOnly.add("default selection");
    }

    const types = choice.branches.map((atom) => {
      switch (atom.kind) {
        case "scalar":
          if (atom.type === "float") runtimeOnly.add("floating-point kind and decimal precision");
          if ("literal" in atom) {
            return JSON.stringify(atom.literal);
          }

          if (atom.regex) {
            runtimeOnly.add("regular expressions");
          }

          if (atom.lower || atom.upper) {
            runtimeOnly.add("numeric bounds");
          }

          if (atom.type === "int") {
            runtimeOnly.add("integer and safe range");
          }

          if (atom.type === "int" || atom.type === "number" || atom.type === "float") {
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
          if (atom.closed) {
            runtimeOnly.add("exact object keys");
          }

          const fields = [...atom.fields].sort(([a], [b]) => compare(a, b));
          const parts: string[] = [];
          for (const [key, field] of fields) {
            const type = render(field.value, depth + 1);
            parts.push(`${JSON.stringify(key)}${field.presence === "optional" ? "?" : ""}: ${type}`);
          }
          if (atom.pattern) {
            const index = `{ [key: string]: ${render(atom.pattern, depth + 1)} }`;
            return parts.length > 0 ? `{ ${parts.join("; ")} } & ${index}` : index;
          }

          if (!atom.closed) {
            parts.push("[key: string]: unknown");
          }

          return parts.length > 0 ? `{ ${parts.join("; ")} }` : "Record<string, never>";
        }
        case "list": {
          const prefix = atom.prefix.map((item) => render(item, depth + 1));
          if (atom.rest) {
            prefix.push(`...(${render(atom.rest, depth + 1)})[]`);
          }

          return `[${prefix.join(", ")}]`;
        }
      }
    });
    const type = types.length > 0 ? [...new Set(types)].sort().join(" | ") : "never";
    outputLength += type.length;
    return type;
  }

  const declaration = `export type Cue_${name} = ${render(value, 0)};\n`;
  return { declaration, runtimeOnly: [...runtimeOnly].sort() };
}
