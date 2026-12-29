import { analyze, AnalysisContext } from "./analyze.js";
import type { FileImports, ImportBinding, ProgramModel } from "./analyze.js";
import { fail, limits, present } from "./ast.js";
import type { ImportDeclaration, Span } from "./ast.js";
import { parse } from "./parser.js";

export interface Source {
  readonly file: string;
  readonly text: string;
}

export interface ImportRequest {
  /** The import location, including an authored module major version if present. */
  readonly location: string;
  /** The qualifier or the default name inferred from the last path component. */
  readonly packageName: string;
}

export interface LoadOptions {
  /** Supply the selected package's source files synchronously. Return undefined for a missing package. */
  readonly resolveImport?: (request: ImportRequest) => readonly Source[] | undefined;
}

function importRequest({ path, span }: ImportDeclaration): ImportRequest {
  const [location, qualifier, extra] = path.split(":");
  if (
    location === undefined ||
    extra !== undefined ||
    !/^[A-Za-z0-9_.~+/-]+(?:@v(?:0|[1-9][0-9]*))?$/.test(location) ||
    location.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    fail("unsupported", "Expected a supported absolute CUE import path", span);
  }

  if (!present(location.split("/")[0]).includes(".")) {
    fail("unsupported", "CUE standard-library package imports are unsupported", span);
  }

  const packageName = qualifier ?? present(location.split("/").at(-1)).split("@")[0];
  if (packageName === undefined || !/^[A-Za-z][A-Za-z_0-9]*$/.test(packageName)) {
    fail("unsupported", "Expected a CUE import package name or explicit qualifier", span);
  }

  return { location, packageName };
}

export function loadPackage(source: string | readonly Source[], options: LoadOptions): ProgramModel {
  const context = new AnalysisContext();
  const active = new Set<string>();
  const loaded = new Map<string, ProgramModel>();
  let fileCount = 0;
  let textLength = 0;

  const loadSources = (inputs: readonly Source[], origin?: { name: string; span: Span }): ProgramModel => {
    if (inputs.length === 0 && origin) {
      fail("reference", "The CUE import resolver returned an empty package", origin.span);
    }

    fileCount += inputs.length;
    if (fileCount <= limits.files) {
      for (const input of inputs) {
        textLength += input.text.length;
      }
    }

    if (fileCount > limits.files || textLength > limits.source) {
      if (origin) {
        fail("limit", "CUE import graph exceeds the source limit", origin.span);
      }

      throw new RangeError("CUE package input exceeds the source limit");
    }

    const files = inputs.map(({ text, file }) => parse(text, file));
    const imports = new Map<string, FileImports>();
    const filenames = new Set<string>();
    const fileScopedNames = files.some((file) => file.imports.length > 0 || file.hasLetDeclarations);
    for (const file of files) {
      if (file.packageName !== files[0]?.packageName || (files.length > 1 && file.packageName === undefined)) {
        fail("unsupported", "Composition requires files from a single named CUE package", file.span);
      }

      if (origin && file.packageName !== origin.name) {
        fail("reference", `Imported CUE sources must declare package ${origin.name}`, file.span);
      }

      if (fileScopedNames && filenames.has(file.span.file)) {
        fail("unsupported", "CUE packages with imports or let bindings require distinct source names", file.span);
      }

      filenames.add(file.span.file);
    }

    for (const file of files) {
      if (file.imports.length === 0) {
        continue;
      }

      const localNames = new Set(
        file.declarations.flatMap((declaration) =>
          declaration.kind === "field" && !declaration.quoted ? [declaration.name] : [],
        ),
      );
      const bindings = new Map<string, ImportBinding>();
      for (const spec of file.imports) {
        context.budget.consume(spec.span, 1 + Math.ceil(spec.path.length / 32));
        const standard =
          spec.path === "strings" || spec.path === "list" || spec.path === "time" || spec.path === "encoding/json"
            ? spec.path
            : undefined;
        const request =
          standard === undefined
            ? importRequest(spec)
            : { location: standard, packageName: standard === "encoding/json" ? "json" : standard };
        const alias = spec.alias ?? request.packageName;
        if (localNames.has(alias) || bindings.has(alias)) {
          fail("reference", `CUE import name ${alias} is already declared in this file`, spec.span);
        }

        if (
          [
            "int",
            "float",
            "number",
            "string",
            "bool",
            "null",
            "true",
            "false",
            "for",
            "if",
            "let",
            "import",
            "package",
          ].includes(alias)
        ) {
          fail("unsupported", "This CUE import name shadows a reserved or predeclared name", spec.span);
        }

        if (standard !== undefined) {
          bindings.set(alias, { spec, standard });
          continue;
        }

        const key = `${request.location}:${request.packageName}`;
        let model = loaded.get(key);
        if (!model) {
          if (active.has(key)) {
            fail("cycle", `Cyclic CUE import ${spec.path}`, spec.span);
          }

          if (active.size >= limits.depth || fileCount >= limits.files) {
            fail("limit", "CUE import graph exceeds the source limit", spec.span);
          }

          const sources = options.resolveImport?.(request);
          if (sources === undefined) {
            fail("reference", `Unable to resolve CUE import ${spec.path}`, spec.span);
          }

          active.add(key);
          model = loadSources(sources, { name: request.packageName, span: spec.span });
          active.delete(key);
          loaded.set(key, model);
        }

        bindings.set(alias, { spec, model });
      }

      imports.set(file.span.file, bindings);
    }

    return analyze(files, imports, context);
  };

  return loadSources(typeof source === "string" ? [{ file: "<input>", text: source }] : source);
}
