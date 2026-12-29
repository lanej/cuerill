import { analyze } from "./analyze.js";
import { fail, limits, present } from "./ast.js";
import { complete } from "./complete.js";
import { compile } from "./compiler.js";
import { resolveDeferred } from "./deferred.js";
import { evaluate, exportJson } from "./evaluate.js";
import { parse } from "./parser.js";
import { generate } from "./types.js";
import { generateSchema } from "./schema.js";
import type { TypeOptions } from "./types.js";
import type { Choice } from "./value.js";

export { CueError } from "./ast.js";
export type {
  ArithmeticOperator,
  ArithmeticTerm,
  Comprehension,
  ComprehensionClause,
  CueFile,
  Declaration,
  Diagnostic,
  Expr,
  FieldSelector,
  IndexSelector,
  IntegerOperator,
  LabelPattern,
  ListComprehension,
  ListItem,
  Path,
  Selector,
  SliceSelector,
  Span,
} from "./ast.js";
export type { Validator } from "./compiler.js";
export type { Evaluation, Json } from "./evaluate.js";
export { parse } from "./parser.js";
export type { TypeOptions, TypeOutput } from "./types.js";

export interface Source {
  readonly file: string;
  readonly text: string;
}

/** Parse and analyze one CUE file or a group of files in the same package.
 * Hosts supply text and source names. This function performs no I/O.
 */
export function load(source: string | readonly Source[]) {
  const inputs = typeof source === "string" ? [{ file: "<input>", text: source }] : source;
  if (inputs.length > limits.files || inputs.reduce((size, input) => size + input.text.length, 0) > limits.source) {
    throw new RangeError("CUE package input exceeds the source limit");
  }

  const files = inputs.map((input) => parse(input.text, input.file));
  const program = analyze(files);
  const select = (name?: string): Choice => {
    if (name === undefined) {
      return program.root;
    }

    const field = program.fields.get(name);
    let value = program.definitions.get(name);
    if (!name.startsWith("#") && field?.presence === "regular") {
      value = field.value;
    }

    if (!value) {
      fail("reference", `Unknown CUE selection ${name}`, present(program.root.sources[0]));
    }

    return value;
  };

  const compileTime = (value: Choice) => (program.deferred ? resolveDeferred(value, true) : value);

  return {
    /** Project concrete fields and resolve defaults. Omit optional fields. */
    evaluate: (name?: string) => evaluate(select(name), program.deferred),
    /** Export compact JSON with UTF-16-sorted object keys. Throws CueError on failure. */
    exportJson: (name?: string) => exportJson(select(name), program.deferred),
    /** Compile a reusable shape validator for already parsed JSON-compatible input. */
    compile: (name: string) => compile(compileTime(select(name))),
    /** Unify external JSON-compatible data with a named schema and return a concrete value. */
    complete: (name: string, input: unknown) => complete(select(name), input, program.deferred),
    /** Export the selected compiled shape as JSON Schema draft 2020-12. */
    jsonSchema: (name: string) => generateSchema(compileTime(select(name))),
    /** Generate TypeScript declarations and list constraints left to runtime. */
    types: (nameOrNames: string | readonly string[], options?: TypeOptions) => {
      const names = typeof nameOrNames === "string" ? [nameOrNames] : nameOrNames;
      if (names.length === 0 || names.length > limits.alternatives) {
        fail("limit", "Expected a nonempty list of at most 128 type selections", present(program.root.sources[0]));
      }

      const selections = names.map((name) => {
        const value = select(name);
        if (!/^#?[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          fail("unsupported", "Type generation requires an identifier selection", present(value.sources[0]));
        }

        return { name: name.replace(/^#/, ""), span: present(value.sources[0]), prepare: () => compileTime(value) };
      });
      return generate(selections, options);
    },
  };
}

/** Compile a reusable boolean validator for a named CUE definition. */
export function compileCueValidator(source: string, definition: string): (input: unknown) => boolean {
  return load(source).compile(definition).check;
}
