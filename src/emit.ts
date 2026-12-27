import { fail, limits, present } from "./ast.js";
import { dispatchKey } from "./compiler.js";
import type { Atom, Choice } from "./value.js";

const helper = String.raw`
const has = Object.hasOwn;
const keys = Object.keys;
const enumerable = Function.call.bind(Object.prototype.propertyIsEnumerable);
const array = Array.isArray;
const proto = Object.getPrototypeOf;
const integer = Number.isSafeInteger;
const number = x => typeof x === 'number' && Number.isFinite(x) && (!Number.isInteger(x) || integer(x));
const string = (x, f) => typeof x === 'string' && x.length <= ${String(limits.string)}
  && (f[1] -= x.length) >= 0 && !/[\uD800-\uDFFF]/u.test(x);
const object = x => x !== null && typeof x === 'object' && !array(x)
  && (proto(x) === Object.prototype || proto(x) === null);
const step = (f, d) => --f[0] >= 0 && d <= ${String(limits.depth)};
function json(x, f, d) {
  if (!step(f, d)) return false;
  if (x === null || typeof x === 'boolean' || number(x) || string(x, f)) return true;
  if (array(x)) {
    for (let i = 0; i < x.length; i++) if (!has(x, i) || !json(x[i], f, d + 1)) return false;
    return true;
  }
  if (!object(x)) return false;
  for (const k in x) if (has(x, k) && (!string(k, f) || !json(x[k], f, d + 1))) return false;
  return true;
}
`;

class Emitter {
  private readonly names = new Map<Choice | Atom, string>();
  private readonly statements: string[] = [];
  private length = 0;

  private add(statement: string, node: Choice | Atom): void {
    this.length += statement.length;
    if (this.length > limits.source) {
      fail("limit", "Generated validator exceeds the text limit", present(node.sources[0]));
    }

    this.statements.push(statement);
  }

  private function(node: Choice | Atom, depth: number): string {
    const previous = this.names.get(node);
    if (previous !== undefined) {
      return previous;
    }

    const name = "v" + this.names.size.toString();
    this.names.set(node, name);
    if (depth > limits.depth || this.names.size > limits.work) {
      fail("limit", "Code generation limit exceeded", present(node.sources[0]));
    }

    const body = "branches" in node ? this.choice(node, depth) : this.atom(node, depth);
    this.add(`function ${name}(x, f, d) {\n${body}\n}`, node);
    return name;
  }

  private choice(value: Choice, depth: number): string {
    const alternatives = value.branches.map((branch) => this.function(branch, depth));
    const first = alternatives[0];
    if (alternatives.length < 2) {
      return first !== undefined ? `return ${first}(x, f, d);` : "return false;";
    }

    const tag = dispatchKey(value.branches);
    if (tag === undefined) {
      return `return step(f, d) && (${alternatives.map((name) => name + "(x, f, d)").join(" || ")});`;
    }

    const key = JSON.stringify(tag);
    const cases = value.branches.map((branch, index) => {
      if (branch.kind !== "struct") {
        throw Error("Expected a tagged struct");
      }

      const literal = branch.fields.get(tag)?.value.branches[0];
      if (literal?.kind !== "scalar") {
        throw Error("Expected a scalar tag");
      }

      return `case ${JSON.stringify(literal.literal)}: return ${present(alternatives[index])}(x, f, d);`;
    });

    return `if (!object(x) || !has(x, ${key})) return false;
switch (x[${key}]) {
${cases.join("\n")}
default: return false;
}`;
  }

  private atom(atom: Atom, depth: number): string {
    switch (atom.kind) {
      case "scalar": {
        const conditions: string[] = ["step(f, d)"];
        const primitive = {
          any: "json(x, f, d)",
          bool: 'typeof x === "boolean"',
          null: "x === null",
          number: "number(x)",
          int: "integer(x)",
          string: "string(x, f)",
        };
        conditions.push(primitive[atom.type]);
        if ("literal" in atom) {
          conditions.push(`x === ${JSON.stringify(atom.literal)}`);
        }

        if (atom.lower) {
          conditions.push(`x ${atom.lower.inclusive ? ">=" : ">"} ${String(atom.lower.value)}`);
        }

        if (atom.upper) {
          conditions.push(`x ${atom.upper.inclusive ? "<=" : "<"} ${String(atom.upper.value)}`);
        }

        for (const regex of atom.regex ?? []) {
          const name = "r" + this.statements.length.toString();
          this.add(`const ${name} = /${regex.source}/u;`, atom);
          conditions.push(`${name}.test(x)`);
        }
        return "return " + conditions.join(" && ") + ";";
      }
      case "list": {
        const prefix = atom.prefix.map((item, index) => {
          const check = this.function(item, depth + 1);
          return `if (!has(x, ${String(index)}) || !${check}(x[${String(index)}], f, d + 1)) return false;`;
        });
        const rest = atom.rest ? this.function(atom.rest, depth + 1) : undefined;
        const items =
          rest !== undefined
            ? `for (let i = ${String(prefix.length)}; i < x.length; i++) if (!has(x, i) || !${rest}(x[i], f, d + 1)) return false;`
            : "";

        return `if (!step(f, d) || !array(x) || x.length ${rest !== undefined ? "<" : "!=="} ${String(prefix.length)}) return false;
${prefix.join("\n")}
${items}
return true;`;
      }
      case "struct": {
        if (atom.closed && !atom.pattern && [...atom.fields.values()].every((field) => field.presence !== "optional")) {
          const fixed = [...atom.fields].sort(([a], [b]) => Number(a > b) - Number(a < b));
          const conditions = fixed.map(([key, field]) => {
            const label = JSON.stringify(key);
            return `enumerable(x, ${label}) && ${this.function(field.value, depth + 1)}(x[${label}], f, d + 1)`;
          });
          const checks = ["step(f, d)", "object(x)", `keys(x).length === ${String(fixed.length)}`, ...conditions];
          return "return " + checks.join(" && ") + ";";
        }

        const required: string[] = [];
        const cases: string[] = [];
        for (const [key, field] of [...atom.fields].sort(([a], [b]) => Number(a > b) - Number(a < b))) {
          const label = JSON.stringify(key);
          const check = this.function(field.value, depth + 1);
          if (field.presence !== "optional") {
            required.push(`if (!enumerable(x, ${label})) return false;`);
          }

          cases.push(`case ${label}: if (!${check}(x[k], f, d + 1)) return false; break;`);
        }
        let fallback = atom.closed ? undefined : "json";
        if (atom.pattern) {
          fallback = this.function(atom.pattern, depth + 1);
        }

        if (fallback !== undefined) {
          cases.push(`default: if (!string(k, f) || !${fallback}(x[k], f, d + 1)) return false;`);
        } else {
          cases.push("default: return false;");
        }

        return `if (!step(f, d) || !object(x)) return false;
${required.join("\n")}
for (const k in x) {
  if (!has(x, k)) continue;
  switch (k) {
    ${cases.join("\n    ")}
  }
}
return true;`;
      }
    }
  }

  emit(value: Choice): string {
    const check = this.function(value, 0);

    return (
      helper +
      this.statements.join("\n") +
      `\nexport function check(input) { return ${check}(input, [${String(limits.work)}, ${String(limits.source * 8)}], 0); }\n`
    );
  }
}

export function emitValidator(value: Choice): string {
  return new Emitter().emit(value);
}
