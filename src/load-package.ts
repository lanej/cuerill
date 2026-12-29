import { analyze, AnalysisContext } from "./analyze.js";
import type { FileImports, ImportBinding, ProgramModel } from "./analyze.js";
import { CueError, fail, limits, present } from "./ast.js";
import type { CueFile, ImportDeclaration, Span } from "./ast.js";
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

const defaultLanguageVersion = "v0.17.0";
export type CueLanguageVersion = typeof defaultLanguageVersion;

export interface ModuleLanguageVersion {
  readonly version: string;
  /** Location of the version in the host's module manifest, if available. */
  readonly span?: Span;
}

export interface ResolvedPackage {
  readonly sources: readonly Source[];
  readonly moduleLanguageVersion?: ModuleLanguageVersion;
}

export interface LoadOptions {
  /** Fallback for sources without a version declaration or module language version. */
  readonly languageVersion?: string;
  /** Language version declared by the root package's module. */
  readonly moduleLanguageVersion?: ModuleLanguageVersion;
  /** Supply package files and optional module language metadata, or undefined if missing. */
  readonly resolveImport?: (request: ImportRequest) => readonly Source[] | ResolvedPackage | undefined;
}

export interface LoadedProgram extends ProgramModel {
  readonly languageVersion: CueLanguageVersion;
}

export interface ModulePackage extends ResolvedPackage {
  readonly identity: string;
  /** Only these files can introduce dependencies when legacy vendor build inherits source files. */
  readonly leafFiles?: ReadonlySet<string>;
}

export interface ModuleResolution {
  readonly instance: ModulePackage;
  readonly request: ImportRequest;
}

export interface ModulePackages {
  readonly root: ModulePackage;
  readonly resolve: (request: ImportRequest, from: ModulePackage, span: Span) => ModuleResolution | undefined;
  readonly canonicalize?: (
    request: ImportRequest,
    from: ModulePackage,
    span: Span,
    phase: "discover" | "link",
  ) => ImportRequest;
}

function supportedVersion(version: string, span: Span): CueLanguageVersion {
  if (version !== defaultLanguageVersion) {
    fail(
      "unsupported",
      `Unsupported CUE language version ${JSON.stringify(version)}. Supported version is ${defaultLanguageVersion}`,
      span,
    );
  }

  return version;
}

export function conflictingFileVersion(file: Span, module: ModuleLanguageVersion): never {
  throw new CueError({
    code: "conflict",
    message: `A CUE file with @version cannot belong to a module that declares language version ${JSON.stringify(module.version)}`,
    path: [],
    sources: module.span === undefined ? [file] : [file, module.span],
  });
}

function packageVersion(
  files: readonly CueFile[],
  fallback: string,
  moduleVersion: ModuleLanguageVersion | undefined,
): CueLanguageVersion {
  const first = present(files[0]);
  if (moduleVersion !== undefined) {
    for (const file of files) {
      if (file.languageVersion !== undefined) {
        conflictingFileVersion(file.languageVersion.span, moduleVersion);
      }
    }

    return supportedVersion(moduleVersion.version, moduleVersion.span ?? first.span);
  }

  for (const file of files) {
    const declaration = file.languageVersion;
    supportedVersion(declaration?.version ?? fallback, declaration?.span ?? file.span);
  }

  return defaultLanguageVersion;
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

export function loadPackage(source: string | readonly Source[], options: LoadOptions): LoadedProgram {
  const sources = typeof source === "string" ? [{ file: "<input>", text: source }] : source;
  return loadPackages(sources, options);
}

export function loadModulePackages(packages: ModulePackages): LoadedProgram {
  return loadPackages(packages.root.sources, {}, packages);
}

function standardPackage(path: string): Extract<ImportBinding, { readonly standard: string }>["standard"] | undefined {
  return path === "strings" || path === "list" || path === "time" || path === "encoding/json" ? path : undefined;
}

function requestKey({ location, packageName }: ImportRequest): string {
  return `${location}:${packageName}`;
}

function loadPackages(sources: readonly Source[], options: LoadOptions, modules?: ModulePackages): LoadedProgram {
  const context = new AnalysisContext();
  const active = new Set<string>();
  const loaded = new Map<string, LoadedProgram>();
  const fallbackVersion = options.languageVersion ?? defaultLanguageVersion;
  let fileCount = 0;
  let textLength = 0;
  const prepared = new Map<string, { files: readonly CueFile[]; languageVersion: CueLanguageVersion }>();
  const discovered = new Map<string, Map<string, ModulePackage>>();
  const reverseRoutes = new Map<string, Map<string, ImportRequest>>();
  const contextualRoutes = new Map<string, Map<string, ImportRequest>>();

  const prepare = (
    inputs: readonly Source[],
    moduleVersion: ModuleLanguageVersion | undefined,
    origin?: { name: string; span: Span },
  ) => {
    if (inputs.length === 0) {
      if (origin) fail("reference", "The CUE import resolver returned an empty package", origin.span);

      throw new RangeError("At least one CUE source file is required");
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
    const languageVersion = packageVersion(files, fallbackVersion, moduleVersion);
    return { files, languageVersion };
  };

  // Replacement imports link to the package graph that discovery actually found.
  // A physical import cannot add its original namespace during linking.
  const canonicalize = modules?.canonicalize;
  const discover = (instance: ModulePackage, origin?: { name: string; span: Span }, depth = 0): void => {
    if (prepared.has(instance.identity)) return;

    if (depth > limits.depth) fail("limit", "CUE import graph exceeds the nesting limit", present(origin).span);

    const work = prepare(instance.sources, instance.moduleLanguageVersion, origin);
    prepared.set(instance.identity, work);
    const reverse = new Map<string, ImportRequest>();
    const contextual = new Map<string, ImportRequest>();
    reverseRoutes.set(instance.identity, reverse);
    contextualRoutes.set(instance.identity, contextual);
    for (const file of work.files) {
      if (instance.leafFiles !== undefined && !instance.leafFiles.has(file.span.file)) continue;

      for (const spec of file.imports) {
        if (standardPackage(spec.path) !== undefined) continue;

        context.budget.consume(spec.span, 1 + Math.ceil(spec.path.length / 32));
        const authored = importRequest(spec);
        const request = present(canonicalize)(authored, instance, spec.span, "discover");
        const imported = present(modules).resolve(request, instance, spec.span);
        if (imported === undefined) fail("reference", `Unable to resolve CUE import ${spec.path}`, spec.span);

        const key = requestKey(imported.request);
        const rewritten = requestKey(request);
        const original = requestKey(authored);
        if (original !== rewritten) reverse.set(original, request);

        if (rewritten !== key) contextual.set(rewritten, imported.request);

        const matches = discovered.get(key) ?? new Map<string, ModulePackage>();
        matches.set(imported.instance.identity, imported.instance);
        discovered.set(key, matches);
        discover(imported.instance, { name: request.packageName, span: spec.span }, depth + 1);
      }
    }
  };

  const resolveModule = (
    request: ImportRequest,
    instance: ModulePackage,
    spec: ImportDeclaration,
  ): ModulePackage | undefined => {
    const resolver = present(modules);
    if (canonicalize === undefined) return resolver.resolve(request, instance, spec.span)?.instance;

    const linked = canonicalize(request, instance, spec.span, "link");
    const key = requestKey(linked);
    // The package's contextual routes are applied after its authored reverse routes during discovery.
    // Linking applies one recorded route to the globally canonicalized request.
    const routed =
      contextualRoutes.get(instance.identity)?.get(key) ?? reverseRoutes.get(instance.identity)?.get(key) ?? linked;
    const matches = discovered.get(requestKey(routed));
    if (matches?.size === 1) return matches.values().next().value;

    if (matches !== undefined) fail("unsupported", `Ambiguous CUE replacement import ${linked.location}`, spec.span);

    fail("reference", `No CUE dependency found for import ${routed.location}`, spec.span);
  };

  const loadSources = (
    inputs: readonly Source[],
    moduleVersion: ModuleLanguageVersion | undefined,
    origin?: { name: string; span: Span },
    instance?: ModulePackage,
  ): LoadedProgram => {
    const work = instance === undefined ? undefined : prepared.get(instance.identity);
    const { files, languageVersion } = work ?? prepare(inputs, moduleVersion, origin);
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
        const standard = standardPackage(spec.path);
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

        const modulePackage = modules === undefined ? undefined : resolveModule(request, present(instance), spec);
        const key = modulePackage?.identity ?? requestKey(request);
        let model = loaded.get(key);
        if (!model) {
          if (active.has(key)) {
            fail("cycle", `Cyclic CUE import ${spec.path}`, spec.span);
          }

          if (active.size >= limits.depth || (canonicalize === undefined && fileCount >= limits.files)) {
            fail("limit", "CUE import graph exceeds the source limit", spec.span);
          }

          const resolution = modules === undefined ? options.resolveImport?.(request) : modulePackage;
          if (resolution === undefined) {
            fail("reference", `Unable to resolve CUE import ${spec.path}`, spec.span);
          }

          const sources = "sources" in resolution ? resolution.sources : resolution;
          const importedModuleVersion = "sources" in resolution ? resolution.moduleLanguageVersion : undefined;
          active.add(key);
          model = loadSources(
            sources,
            importedModuleVersion,
            { name: request.packageName, span: spec.span },
            modulePackage,
          );
          active.delete(key);
          loaded.set(key, model);
        }

        bindings.set(alias, { spec, model });
      }

      imports.set(file.span.file, bindings);
    }

    return { ...analyze(files, imports, context), languageVersion };
  };

  const root = modules?.root;
  if (root !== undefined) {
    if (canonicalize !== undefined) discover(root);

    active.add(root.identity);
  }

  return loadSources(sources, root?.moduleLanguageVersion ?? options.moduleLanguageVersion, undefined, root);
}
