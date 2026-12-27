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

export function generate(selections: readonly { value: Choice; name: string }[]): TypeOutput {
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

    // A closed branch cannot contain fields declared only by another branch.
    // Express this explicitly so TypeScript can read optional union members
    // without introducing fields that open or patterned structs may accept.
    const unionKeys = new Set<string>();
    if (choice.branches.length > 1 && choice.branches.every(atom => atom.kind === "struct")) {
      for (const atom of choice.branches) {
        if (atom.kind !== "struct") continue;
        for (const key of atom.fields.keys()) {
          if (--remaining < 0) {
            fail("limit", "Type generation work limit exceeded", present(choice.sources[0]));
          }
          unionKeys.add(key);
        }
      }
    }
    const types = choice.branches.map((atom) => {
      switch (atom.kind) {
        case "scalar":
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

          if (atom.type === "int" || atom.type === "number") {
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
          } else {
            for (const key of [...unionKeys].sort(compare)) {
              if (--remaining < 0) {
                fail("limit", "Type generation work limit exceeded", present(choice.sources[0]));
              }
              if (!atom.fields.has(key)) parts.push(`${JSON.stringify(key)}?: never`);
            }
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

  const declaration = [...selections].sort((a, b) => compare(a.name, b.name)).map(({ value, name }) => {
    const alias = `export type Cue_${name} = ${render(value, 0)};\n`;
    outputLength += alias.length;
    if (outputLength > limits.source) {
      fail("limit", "Type generation output limit exceeded", present(value.sources[0]));
    }
    return alias;
  }).join("");
  return { declaration, runtimeOnly: [...runtimeOnly].sort() };
}
