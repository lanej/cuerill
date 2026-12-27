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
const hasNativeWellFormed = typeof String.prototype.isWellFormed === 'function';
function wellFormed(value) {
  if (hasNativeWellFormed) return value.isWellFormed();
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdfff) {
      const next = value.charCodeAt(++index);
      if (unit >= 0xdc00 || !(next >= 0xdc00 && next <= 0xdfff)) return false;
    }
  }
  return true;
}
const spendText = (x, f) => (f.text -= x.length) >= 0 && x.length <= ${String(limits.string)};
const string = (x, f) => typeof x === 'string' && spendText(x, f) && wellFormed(x);
const object = x => x !== null && typeof x === 'object' && !array(x)
  && (proto(x) === Object.prototype || proto(x) === null);
const step = (f, d) => --f.remaining >= 0 && d <= ${String(limits.depth)};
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

    // A singleton choice contributes no runtime checks of its own.
    if ("branches" in node && node.branches.length === 1) {
      const target = this.function(present(node.branches[0]), depth);
      this.names.set(node, target);
      return target;
    }

    const body = "branches" in node ? this.choice(node, depth) : this.atom(node, depth);
    this.add(`function ${name}(x, f, d) {\n${body}\n}`, node);
    return name;
  }

  private choice(value: Choice, depth: number): string {
    const alternatives = value.branches.map((branch) => this.function(branch, depth));
    if (alternatives.length === 0) {
      return "return false;";
    }

    const tag = dispatchKey(value.branches);
    if (tag === undefined) {
      return `if (!step(f, d)) return false;
const outer = f.tryingAlternatives;
f.tryingAlternatives = true;
try {
  return ${alternatives.map((name) => name + "(x, f, d)").join(" || ")};
} finally {
  f.tryingAlternatives = outer;
}`;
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
        if (atom.type === "string" && typeof atom.literal === "string") {
          return `return step(f, d) && typeof x === 'string' && spendText(x, f) && x === ${JSON.stringify(atom.literal)};`;
        }

        const conditions: string[] = ["step(f, d)"];
        const primitive = {
          any: "json(x, f, d)",
          bool: 'typeof x === "boolean"',
          null: "x === null",
          number: "number(x)",
          int: "integer(x)",
          string: "string(x, f)",
        };
        const ascii = atom.type === "string" && atom.regex?.some((regex) => regex.asciiOnly) === true;
        conditions.push(ascii ? 'typeof x === "string" && spendText(x, f)' : primitive[atom.type]);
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
          this.add(`const ${name} = /${regex.expression.source}/u;`, atom);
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
        const required: string[] = [];
        const checks: string[] = [];
        const cases: string[] = [];
        for (const [key, field] of [...atom.fields].sort(([a], [b]) => Number(a > b) - Number(a < b))) {
          const label = JSON.stringify(key);
          const check = this.function(field.value, depth + 1);
          if (field.presence !== "optional") {
            required.push(`if (!enumerable(x, ${label})) return false;`);
            checks.push(`enumerable(x, ${label}) && ${check}(x[${label}], f, d + 1)`);
          }

          cases.push(`case ${label}: if (!${check}(x[k], f, d + 1)) return false; break;`);
        }
        const fixed = atom.closed && !atom.pattern && required.length === atom.fields.size;
        // Retried branches spend their budget in the same input key order as closures.
        const fast = fixed
          ? `if (!f.tryingAlternatives) return ${[`keys(x).length === ${String(checks.length)}`, ...checks].join(" && ")};`
          : "";
        let fallback = atom.closed ? undefined : "json";
        if (atom.pattern) {
          fallback = this.function(atom.pattern, depth + 1);
        }

        if (fallback !== undefined) {
          cases.push(`default: if (!string(k, f) || !${fallback}(x[k], f, d + 1)) return false;`);
        } else {
          cases.push("default: string(k, f); return false;");
        }

        return `if (!step(f, d) || !object(x)) return false;
${fast}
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
      `\nexport function check(input) { const f = { remaining: ${String(limits.work)}, text: ${String(limits.source * 8)}, tryingAlternatives: false }; return ${check}(input, f, 0) && f.text >= 0; }\n`
    );
  }
}

export function emitValidator(value: Choice): string {
  return new Emitter().emit(value);
}
