import { fail, limits, present } from "./ast.js";
import { complete } from "./complete.js";
import { compile } from "./compiler.js";
import { prepareDeferred } from "./deferred.js";
import { evaluate, exportJson } from "./evaluate.js";
import { loadModulePackages, loadPackage } from "./load-package.js";
import type { LoadedProgram, LoadOptions, Source } from "./load-package.js";
import { readModulePackages } from "./module-loader.js";
import type { ModuleHost, ModuleOptions } from "./module-loader.js";
import { generate } from "./types.js";
import { generateSchema } from "./schema.js";
import type { TypeOptions } from "./types.js";
import { Budget, viable } from "./value.js";
import type { Atom, Choice } from "./value.js";

export { CueError } from "./ast.js";
export type {
  ArithmeticOperator,
  ArithmeticTerm,
  BuiltinName,
  Comprehension,
  ComprehensionClause,
  CueFile,
  Declaration,
  Diagnostic,
  Expr,
  FieldSelector,
  ImportDeclaration,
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

export type {
  CueLanguageVersion,
  ImportRequest,
  LoadOptions,
  ModuleLanguageVersion,
  ResolvedPackage,
  Source,
} from "./load-package.js";

export type { LocalModuleRequest, ModuleFiles, ModuleHost, ModuleOptions, ModuleRequest } from "./module-loader.js";

const qualifiedDefinition = /^(?:#?[A-Za-z_][A-Za-z0-9_]*\.)+#[A-Za-z_][A-Za-z0-9_]*$/;

function nestedSelection(
  root: Choice,
  topLevel: (name: string) => Choice | undefined,
  name: string,
): Choice | undefined {
  if (!qualifiedDefinition.test(name)) return undefined;

  const segments = name.split(".", limits.depth + 1);
  const span = present(root.sources[0]);
  if (segments.length > limits.depth) fail("limit", "CUE selection path depth limit exceeded", span);

  const budget = new Budget();
  const seen = new WeakMap<Atom, boolean>();
  let value = topLevel(present(segments[0]));
  for (const segment of segments.slice(1)) {
    if (value === undefined) return undefined;

    const atom = value.branches[0];
    if (value.branches.length !== 1 || atom?.kind !== "struct") {
      fail("unsupported", "A nested CUE selection requires an unambiguous struct", present(value.sources[0]));
    }

    if (!viable(atom, budget, 0, seen)) {
      fail("unsupported", "Selecting through an impossible CUE struct is unsupported", present(value.sources[0]));
    }

    if (segment.startsWith("#")) {
      value = atom.definitions?.get(segment);
    } else {
      const field = atom.fields.get(segment);
      value = field?.presence === "regular" && field.references === undefined ? field.value : undefined;
    }
  }
  return value;
}

/** Parse and analyze a package and its imports using source text supplied by the host. */
export function load(source: string | readonly Source[], options: LoadOptions = {}) {
  return exposeProgram(loadPackage(source, options));
}

/** Load a named CUE package instance from a host-supplied module. */
export function loadModule(host: ModuleHost, options: ModuleOptions = {}) {
  return exposeProgram(loadModulePackages(readModulePackages(host, options)));
}

function exposeProgram(program: LoadedProgram) {
  const topLevel = (name: string): Choice | undefined => {
    if (name.startsWith("#")) return program.definitions.get(name);

    const field = program.fields.get(name);
    return field?.presence === "regular" ? field.value : undefined;
  };

  const select = (name?: string): Choice => {
    if (name === undefined) {
      return program.root;
    }

    const value = topLevel(name) ?? nestedSelection(program.root, topLevel, name);

    if (!value) {
      fail("reference", `Unknown CUE selection ${name}`, present(program.root.sources[0]));
    }

    return value;
  };

  const resolve = program.deferred || program.hasConditionalFields;
  const prepare = () => (resolve ? prepareDeferred() : (value: Choice) => value);

  return {
    /** Effective CUE language version for the root package. */
    languageVersion: program.languageVersion,
    /** Project concrete fields and resolve defaults. Omit optional fields. */
    evaluate: (name?: string) => evaluate(select(name), resolve),
    /** Export compact JSON with UTF-16-sorted object keys. Throws CueError on failure. */
    exportJson: (name?: string) => exportJson(select(name), resolve),
    /** Compile a reusable shape validator for already parsed JSON-compatible input. */
    compile: (name: string) => compile(select(name), prepare(), program.hasDefinitionCaptures),
    /** Unify external JSON-compatible data with a named schema and return a concrete value. */
    complete: (name: string, input: unknown) => complete(select(name), input, resolve),
    /** Export the selected compiled shape as JSON Schema draft 2020-12. */
    jsonSchema: (name: string) => generateSchema(select(name), prepare()),
    /** Generate TypeScript declarations and list constraints left to runtime. */
    types: (nameOrNames: string | readonly string[], options?: TypeOptions) => {
      const names = typeof nameOrNames === "string" ? [nameOrNames] : nameOrNames;
      if (names.length === 0 || names.length > limits.alternatives) {
        fail("limit", "Expected a nonempty list of at most 128 type selections", present(program.root.sources[0]));
      }

      const selections = names.map((name) => {
        const value = select(name);
        const label =
          topLevel(name) === undefined && qualifiedDefinition.test(name) ? name.slice(name.lastIndexOf(".") + 1) : name;
        if (!/^#?[A-Za-z_][A-Za-z0-9_]*$/.test(label)) {
          fail("unsupported", "Type generation requires an identifier selection", present(value.sources[0]));
        }

        return {
          name: label.replace(/^#/, ""),
          span: present(value.sources[0]),
          value,
        };
      });
      return generate(selections, prepare(), options);
    },
  };
}

/** Compile a reusable boolean validator for a named CUE definition. */
export function compileCueValidator(source: string, definition: string): (input: unknown) => boolean {
  return load(source).compile(definition).check;
}
