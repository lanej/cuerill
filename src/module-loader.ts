import { fail, limits } from "./ast.js";
import type { Span } from "./ast.js";
import type { ImportRequest, ModulePackage, ModulePackages, Source } from "./load-package.js";
import { compareModuleVersion, readModuleManifest } from "./module-manifest.js";
import type { ModuleDependency, ModuleManifest } from "./module-manifest.js";
import { stringOrder, stringOrderWork } from "./ordering.js";
import { Budget } from "./value.js";

/** Read-only view of one module, rooted at its cue.mod directory's parent. */
export interface ModuleFiles {
  /** Read a module-relative POSIX file path. Return undefined for a missing file. */
  readonly readFile: (path: string) => string | undefined;
  /** List immediate file basenames in a module-relative directory. The module root is ".". */
  readonly listFiles: (directory: string) => readonly string[] | undefined;
}

export interface ModuleRequest {
  /** The absolute CUE module path, including its major version suffix. */
  readonly module: string;
  /** An exact version selected from the requirements graph. */
  readonly version: string;
}

export interface ModuleHost extends ModuleFiles {
  /** Open an exact dependency snapshot. The host owns storage and registry access. */
  readonly resolveModule?: (request: ModuleRequest) => ModuleFiles | undefined;
}

export interface ModuleOptions {
  /** Named package's directory relative to the module root. Defaults to ".". */
  readonly directory?: string;
  /** Package name to select when the entry directory contains several packages. */
  readonly packageName?: string;
}

interface MountedModule {
  readonly manifest: ModuleManifest;
  readonly files: ModuleFiles;
  readonly identity: string;
  readonly sources: Map<string, Source | undefined>;
  readonly directories: Map<string, PackageDirectory>;
}

interface PackageFile {
  readonly name: string;
  readonly source: Source;
}

interface PackageDirectory {
  readonly hasCue: boolean;
  readonly files: readonly PackageFile[];
}

const manifestPath = "cue.mod/module.cue";
const localManifestPath = "cue.mod/local-module.cue";
const packageIdentifier = /^[A-Za-z][A-Za-z_0-9]*$/;
const moduleSpan = (file = manifestPath): Span => ({ file, start: 0, end: 0, line: 1, column: 1 });

function directoryParts(path: string, span: Span): string[] {
  if (path === ".") return [];

  const parts = path.split("/");
  if (parts.length > limits.depth) fail("limit", "CUE module directory exceeds the nesting limit", span);

  if (parts.some((part) => !/^[A-Za-z0-9_.~+-]+$/.test(part) || part === "." || part === ".." || part === "cue.mod")) {
    fail("unsupported", "Expected a module-relative CUE package directory", span);
  }

  return parts;
}

function filePackage(source: Source): string | undefined {
  const trivia = /[ \t\r\n]+|\/\/[^\r\n]*/y;
  const skipTrivia = (start: number) => {
    trivia.lastIndex = start;
    let next = start;
    while (trivia.exec(source.text) !== null) next = trivia.lastIndex;
    return next;
  };
  let offset = skipTrivia(0);
  const version = /@version\([^)]*\)/y;
  version.lastIndex = offset;
  if (version.exec(source.text) !== null) {
    offset = skipTrivia(version.lastIndex);
    if (source.text[offset] === ",") offset = skipTrivia(offset + 1);
  }

  if (source.text[offset] === "@") {
    fail(
      "unsupported",
      "CUE module package discovery does not support build or other file attributes",
      moduleSpan(source.file),
    );
  }

  const clause = /package\b/y;
  clause.lastIndex = offset;
  if (clause.exec(source.text) === null) return undefined;

  const name = /[A-Za-z_][A-Za-z_0-9]*/y;
  name.lastIndex = skipTrivia(clause.lastIndex);
  const value = name.exec(source.text)?.[0];
  if (value === undefined) fail("syntax", "Expected CUE package name", moduleSpan(source.file));

  if (value === "_") return undefined;

  if (!packageIdentifier.test(value)) fail("unsupported", "Unsupported CUE package name", moduleSpan(source.file));

  return value;
}

class ModuleReader {
  private readonly budget = new Budget();
  private readonly snapshots = new Map<string, MountedModule>();
  private graph: readonly (MountedModule | ModuleDependency)[] | undefined;
  private readonly instances = new Map<string, ModulePackage | undefined>();
  private readonly owners = new Map<ModulePackage, MountedModule>();
  private readonly root: MountedModule;
  private sourceUnits = 0;
  private sourceCount = 0;

  constructor(private readonly host: ModuleHost) {
    this.root = this.mount(host);
    if (host.readFile(localManifestPath) !== undefined) {
      fail(
        "unsupported",
        "CUE module discovery does not support local manifest overrides",
        moduleSpan(localManifestPath),
      );
    }
  }

  packages({ directory = ".", packageName }: ModuleOptions): ModulePackages {
    const span = this.root.manifest.span;
    const parts = directoryParts(directory, span);
    if (packageName !== undefined && !packageIdentifier.test(packageName)) {
      fail("unsupported", "Expected a named CUE entry package", span);
    }

    const root = this.packageInstance(this.root, parts, packageName, span);
    if (root === undefined) fail("reference", `No matching CUE package in ${directory}`, span);

    return { root, resolve: (request, from, at) => this.resolve(request, from, at) };
  }

  private read(files: ModuleFiles, path: string, prefix?: string): Source | undefined {
    const text = files.readFile(path);
    if (text === undefined) return undefined;

    const file = prefix === undefined ? path : `${prefix}/${path}`;
    this.sourceCount++;
    this.sourceUnits += text.length;
    if (this.sourceCount > limits.files || this.sourceUnits > limits.source) {
      fail("limit", "CUE module input exceeds the aggregate source limit", moduleSpan(file));
    }

    return { file, text };
  }

  private mount(files: ModuleFiles, dependency?: ModuleDependency): MountedModule {
    const qualified = dependency === undefined ? undefined : `${dependency.base}@${dependency.version}`;
    const source = this.read(files, manifestPath, qualified);
    if (source === undefined) {
      fail("reference", "Missing cue.mod/module.cue for CUE module", dependency?.span ?? moduleSpan());
    }

    const manifest = readModuleManifest(source);
    if (dependency !== undefined && manifest.path !== dependency.path) {
      fail("conflict", `Expected CUE module ${dependency.path}, got ${manifest.path}`, manifest.span);
    }

    return {
      manifest,
      files,
      identity: qualified ?? manifest.path,
      sources: new Map(),
      directories: new Map(),
    };
  }

  private dependencySnapshot(dependency: ModuleDependency): MountedModule {
    const id = `${dependency.path}:${dependency.version}`;
    const cached = this.snapshots.get(id);
    if (cached !== undefined) return cached;

    const files = this.host.resolveModule?.({ module: dependency.path, version: dependency.version });
    if (files === undefined) {
      fail("reference", `Unable to open CUE dependency ${dependency.path} at ${dependency.version}`, dependency.span);
    }

    const module = this.mount(files, dependency);
    this.snapshots.set(id, module);
    return module;
  }

  private selectDependencies(): readonly (MountedModule | ModuleDependency)[] {
    const selected = new Map<string, ModuleDependency>();
    const select = (dependency: ModuleDependency) => {
      this.budget.consume(dependency.span);
      if (dependency.path === this.root.manifest.path) return;

      const current = selected.get(dependency.path);
      if (current === undefined || compareModuleVersion(dependency.version, current.version) > 0) {
        selected.set(dependency.path, dependency);
      }
    };
    // The v0.17 loader expands root manifests by one level. The root's
    // dependency list carries the rest of the relevant pins after tidy.
    for (const direct of this.root.manifest.dependencies) {
      if (direct.path === this.root.manifest.path) continue;

      select(direct);
      for (const indirect of this.dependencySnapshot(direct).manifest.dependencies) select(indirect);
    }

    return [this.root, ...selected.values()];
  }

  private directoryFiles(module: MountedModule, directory: string, span: Span): PackageDirectory {
    const cached = module.directories.get(directory);
    if (cached !== undefined) return cached;

    const names = module.files.listFiles(directory) ?? [];
    this.budget.consume(span, names.length);
    const files: PackageFile[] = [];
    const ordered = [...new Set(names)].sort((left, right) => {
      this.budget.consume(span, stringOrderWork(left, right));
      return stringOrder(left, right);
    });
    for (const name of ordered) {
      if (/[\\/\\\\\0]/.test(name)) fail("unsupported", "Expected module host to list only file basenames", span);

      if (
        !name.endsWith(".cue") ||
        name.startsWith(".") ||
        name.startsWith("_") ||
        name.endsWith("_test.cue") ||
        name.endsWith("_tool.cue")
      ) {
        continue;
      }

      const path = directory === "." ? name : `${directory}/${name}`;
      const source = this.sourceFile(module, path);
      if (source === undefined) fail("reference", `Unable to read listed CUE source ${path}`, span);

      const nameInFile = filePackage(source);
      if (nameInFile !== undefined) files.push({ name: nameInFile, source });
    }

    const result = { hasCue: names.some((name) => name.endsWith(".cue")), files };
    module.directories.set(directory, result);
    return result;
  }

  private sourceFile(module: MountedModule, path: string): Source | undefined {
    if (module.sources.has(path)) return module.sources.get(path);

    const source = this.read(module.files, path, module === this.root ? undefined : module.identity);
    module.sources.set(path, source);
    return source;
  }

  private nestedManifest(module: MountedModule, parts: readonly string[]): Source | undefined {
    for (let size = parts.length; size > 0; size--) {
      const directory = parts.slice(0, size).join("/");
      const manifest = this.sourceFile(module, `${directory}/${manifestPath}`);
      if (manifest !== undefined) return manifest;
    }

    return undefined;
  }

  private packageInstance(
    module: MountedModule,
    parts: readonly string[],
    packageName: string | undefined,
    span: Span,
  ): ModulePackage | undefined {
    const nested = this.nestedManifest(module, parts);
    if (nested !== undefined) {
      fail("unsupported", "Load a nested CUE module with its own host root", moduleSpan(nested.file));
    }

    const directory = parts.length === 0 ? "." : parts.join("/");
    const leaf = this.directoryFiles(module, directory, span).files;
    if (packageName === undefined) {
      const names = new Set(leaf.map((file) => file.name));
      if (names.size > 1) fail("conflict", `Several CUE packages in ${directory}. Select a package name`, span);

      packageName = leaf[0]?.name;
    }

    if (packageName === undefined) return undefined;

    const identity = `${module.identity}:${directory}:${packageName}`;
    if (this.instances.has(identity)) return this.instances.get(identity);

    const sources = leaf.filter((file) => file.name === packageName).map((file) => file.source);
    if (sources.length === 0) {
      this.instances.set(identity, undefined);
      return undefined;
    }

    for (let size = parts.length; size > 0; size--) {
      const parent = size === 1 ? "." : parts.slice(0, size - 1).join("/");
      for (const item of this.directoryFiles(module, parent, span).files) {
        if (item.name === packageName) sources.push(item.source);
      }
    }

    const value = { identity, sources, moduleLanguageVersion: module.manifest.language };
    this.instances.set(identity, value);
    this.owners.set(value, module);
    return value;
  }

  private resolve(request: ImportRequest, from: ModulePackage, span: Span): ModulePackage | undefined {
    const importer = this.owners.get(from);
    if (importer === undefined) fail("reference", "Unknown importing CUE package instance", span);

    const [path, major] = request.location.split("@");
    if (path === undefined) return undefined;

    directoryParts(path, span);
    for (const legacy of ["gen", "pkg", "usr"]) {
      const files = this.root.files.listFiles(`cue.mod/${legacy}/${path}`) ?? [];
      this.budget.consume(span, files.length);
      if (files.some((file) => file.endsWith(".cue"))) {
        fail("unsupported", "CUE modules with legacy vendored packages require an explicit host resolver", span);
      }
    }

    // A dependency's own defaults qualify the import if they identify a package.
    // A missing package leaves the original import for the root defaults to resolve.
    const contextual =
      major === undefined && importer !== this.root ? this.lookup(path, undefined, importer, span) : undefined;
    const location = contextual ?? this.lookup(path, major, this.root, span);
    if (location === undefined) return undefined;

    return this.packageInstance(location.module, location.parts, request.packageName, span);
  }

  private lookup(path: string, major: string | undefined, importer: MountedModule, span: Span) {
    // The official loader tries the root requirements before consulting the full graph.
    const roots = [this.root, ...this.root.manifest.dependencies];

    return (
      this.findPackage(roots, path, major, importer, span) ??
      this.findPackage((this.graph ??= this.selectDependencies()), path, major, importer, span)
    );
  }

  private findPackage(
    candidates: Iterable<MountedModule | ModuleDependency>,
    path: string,
    major: string | undefined,
    importer: MountedModule,
    span: Span,
  ): { module: MountedModule; parts: string[] } | undefined {
    let found: { module: MountedModule; parts: string[] } | undefined;
    const omittedMajor = new Set<string>();
    for (const candidate of candidates) {
      this.budget.consume(span);
      const identity = "manifest" in candidate ? candidate.manifest : candidate;
      if (!("manifest" in candidate) && identity.path === this.root.manifest.path) continue;

      const { base } = identity;
      if (!(path === base || path.startsWith(`${base}/`))) continue;

      const selected = major ?? importer.manifest.defaultMajors.get(base);
      if (selected === undefined) {
        if (importer === this.root && omittedMajor.has(base)) {
          fail("conflict", `Multiple CUE major versions for ${base}. Select a major version`, span);
        }

        omittedMajor.add(base);
        continue;
      }

      if (selected !== identity.major) continue;

      const module = "manifest" in candidate ? candidate : this.dependencySnapshot(candidate);
      const directory = path === base ? "." : path.slice(base.length + 1);
      const parts = directoryParts(directory, span);
      if (this.nestedManifest(module, parts) !== undefined || !this.directoryFiles(module, directory, span).hasCue) {
        continue;
      }

      if (found !== undefined) fail("conflict", `Ambiguous CUE package import ${path}`, span);

      found = { module, parts };
    }

    return found;
  }
}

export function readModulePackages(host: ModuleHost, options: ModuleOptions): ModulePackages {
  return new ModuleReader(host).packages(options);
}
