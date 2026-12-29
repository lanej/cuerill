import { CueError, fail, limits } from "./ast.js";
import type { Span } from "./ast.js";
import type { ImportRequest, ModulePackage, ModulePackages, ModuleResolution, Source } from "./load-package.js";
import { isBuildTag, packageIdentifier, readModuleHeader } from "./module-header.js";
import type { PackageFile } from "./module-header.js";
import { compareModuleVersion, readLocalManifest, readModuleManifest } from "./module-manifest.js";
import type {
  DirectoryReplacement,
  ModuleDependency,
  ModuleManifest,
  VersionedReplacement,
} from "./module-manifest.js";
import { parse } from "./parser.js";
import { stringOrder, stringOrderWork } from "./ordering.js";
import { Budget } from "./value.js";

/** Read-only view of one module, rooted at its cue.mod directory's parent. */
export interface ModuleFiles {
  /** Read a module-relative POSIX file path. Return undefined for a missing file. */
  readonly readFile: (path: string) => string | undefined;
  /** List immediate file basenames in a module-relative directory. The module root is ".". */
  readonly listFiles: (directory: string) => readonly string[] | undefined;
  /** Check if a file or directory exists, including an empty legacy cue.mod directory. */
  readonly hasPath?: (path: string) => boolean;
}

export interface ModuleRequest {
  /** The absolute CUE module path, including its major version suffix. */
  readonly module: string;
  /** An exact version selected from the requirements graph. */
  readonly version: string;
}

export interface LocalModuleRequest {
  /** The CUE module path being replaced, including its major version. */
  readonly module: string;
  /** The authored replacement directory. Relative paths are relative to the root module. */
  readonly directory: string;
}

export interface ModuleHost extends ModuleFiles {
  /** Open an exact dependency snapshot. The host owns storage and registry access. */
  readonly resolveModule?: (request: ModuleRequest) => ModuleFiles | undefined;
  /** Open an authorized local replacement. The host interprets the directory and owns all I/O. */
  readonly resolveLocalModule?: (request: LocalModuleRequest) => ModuleFiles | undefined;
}

export interface ModuleOptions {
  /** Named package's directory relative to the module root. Defaults to ".". */
  readonly directory?: string;
  /** Package name to select when the entry directory contains several packages. */
  readonly packageName?: string;
  /** Build tags enabled in the root module. Dependency tags are always unset. */
  readonly buildTags?: readonly string[];
}

interface MountedModule {
  readonly manifest: ModuleManifest;
  readonly files: ModuleFiles;
  readonly identity: string;
  readonly sourcePrefix?: string;
  readonly replacementFor?: string;
  readonly sources: Map<string, Source | undefined>;
  readonly entries: Map<string, DirectoryEntries>;
  readonly directories: Map<string, readonly PackageFile[]>;
}

interface DirectoryEntries {
  readonly names: readonly string[];
  readonly hasCue: boolean;
  readonly hasModuleMarker: boolean;
}

type PackageLocation =
  | { readonly module: MountedModule; readonly parts: string[]; readonly major?: string }
  | { readonly vendored: string; readonly major?: never };

const vendorRoots = ["cue.mod/gen", "cue.mod/pkg", "cue.mod/usr"];

const manifestPath = "cue.mod/module.cue";
const localManifestPath = "cue.mod/local-module.cue";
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

class ModuleReader {
  private readonly budget = new Budget();
  private readonly snapshots = new Map<string, MountedModule>();
  private readonly localSnapshots = new Map<string, MountedModule | CueError>();
  private readonly aliasSnapshots = new Map<string, MountedModule>();
  private readonly aliases = new Map<string, string | null>();
  private graph: readonly (MountedModule | ModuleDependency)[] | undefined;
  private readonly instances = new Map<string, ModulePackage | undefined>();
  private readonly vendorBoundaries = new Map<string, string>();
  private readonly owners = new Map<ModulePackage, MountedModule>();
  private readonly root: MountedModule;
  private readonly legacy: MountedModule;
  private readonly tags = new Set<string>();
  private readonly dependencyTags = new Set<string>();
  private sourceUnits = 0;
  private sourceCount = 0;

  constructor(private readonly host: ModuleHost) {
    const root = this.mount(host);
    const local = this.read(host, localManifestPath);
    this.root =
      local === undefined ? root : { ...root, manifest: readLocalManifest(local, root.manifest, this.budget) };
    this.legacy = this.mounted(this.root.files, this.root.manifest, "local", undefined);
    for (const [module, replacement] of this.root.manifest.replacements) {
      if (replacement.kind === "directory") {
        const mounted = this.localSnapshot(module, replacement);
        if (mounted !== undefined) this.localSnapshots.set(module, mounted);
      } else {
        const base = replacement.target.base;
        const original = module.slice(0, module.lastIndexOf("@"));
        const prior = this.aliases.get(base);
        this.aliases.set(base, prior === undefined || prior === original ? original : null);
      }
    }
  }

  packages({ directory = ".", packageName, buildTags = [] }: ModuleOptions): ModulePackages {
    const span = this.root.manifest.span;
    const parts = directoryParts(directory, span);
    this.budget.consume(span, buildTags.length);
    for (const name of buildTags) {
      this.budget.consume(span, 1 + Math.ceil(name.length / 32));
      if (!isBuildTag(name)) fail("syntax", "Expected a CUE build tag identifier", span);

      this.tags.add(name);
    }

    if (packageName !== undefined && !packageIdentifier.test(packageName)) {
      fail("unsupported", "Expected a named CUE entry package", span);
    }

    const root = this.packageInstance(this.root, parts, packageName, span);
    if (root === undefined) {
      const path = parts.length === 0 ? "." : parts.join("/");
      const excluded = this.directoryFiles(this.root, path, span).find((file) => file.excludedBy !== undefined);
      if (excluded?.excludedBy !== undefined) {
        fail(
          "reference",
          `CUE build attributes excluded files in ${directory}. No matching package was loaded`,
          excluded.excludedBy,
        );
      }

      fail("reference", `No matching CUE package in ${directory}`, span);
    }

    const packages: ModulePackages = { root, resolve: (request, from, at) => this.resolve(request, from, at) };

    return {
      ...packages,
      canonicalize: (request, from, span, phase) => {
        const importer = this.owners.get(from);
        if (this.aliases.size === 0 || (phase === "discover" && importer?.replacementFor === undefined)) return request;

        const [path, major] = request.location.split("@");
        if (path === undefined) return request;

        directoryParts(path, span);
        const canonical = this.canonicalReplacementPath(path, span);

        return canonical === path
          ? request
          : { ...request, location: major === undefined ? canonical : `${canonical}@${major}` };
      },
    };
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

    const manifest = readModuleManifest(source, this.budget);
    this.checkModuleIdentity(manifest, dependency?.path);
    return this.mounted(files, manifest, qualified ?? manifest.path, qualified);
  }

  private checkModuleIdentity(manifest: ModuleManifest, expected: string | undefined): void {
    if (expected !== undefined && manifest.path !== expected) {
      fail("conflict", `Expected CUE module ${expected}, got ${manifest.path}`, manifest.span);
    }
  }

  private mounted(
    files: ModuleFiles,
    manifest: ModuleManifest,
    identity: string,
    sourcePrefix: string | undefined,
  ): MountedModule {
    return {
      manifest,
      files,
      identity,
      ...(sourcePrefix === undefined ? {} : { sourcePrefix }),
      sources: new Map(),
      entries: new Map(),
      directories: new Map(),
    };
  }

  private localSnapshot(module: string, replacement: DirectoryReplacement): MountedModule | CueError | undefined {
    const { directory } = replacement;
    const files = this.host.resolveLocalModule?.({ module, directory });
    if (files === undefined) return undefined;

    const prefix = directory.endsWith("/") ? directory.slice(0, -1) : directory;
    const source = this.read(files, manifestPath, prefix);
    if (source === undefined) return undefined;

    let manifest: ModuleManifest;
    try {
      manifest = readModuleManifest(source, this.budget);
    } catch (error) {
      // An unused replacement's invalid manifest does not affect the root.
      if (error instanceof CueError && error.diagnostic.code !== "limit") return error;

      throw error;
    }

    this.checkModuleIdentity(manifest, module);
    return { ...this.mounted(files, manifest, `${module}:local`, prefix), replacementFor: module };
  }

  private aliasSnapshot(original: string, replacement: VersionedReplacement): MountedModule {
    const cached = this.aliasSnapshots.get(original);
    if (cached !== undefined) return cached;

    const target = replacement.target;
    const files = this.host.resolveModule?.({ module: target.path, version: target.version });
    if (files === undefined) {
      fail(
        "reference",
        `Unable to open CUE replacement ${target.path} at ${target.version} for ${original}`,
        replacement.span,
      );
    }

    const prefix = `${target.base}@${target.version}`;
    const source = this.read(files, manifestPath, prefix);
    if (source === undefined) fail("reference", "Missing cue.mod/module.cue for CUE replacement", replacement.span);

    const manifest = readModuleManifest(source, this.budget);
    this.checkModuleIdentity(manifest, target.path);
    const mounted = { ...this.mounted(files, manifest, `${original}:replacement`, prefix), replacementFor: original };
    this.aliasSnapshots.set(original, mounted);
    return mounted;
  }

  private dependencySnapshot(dependency: ModuleDependency): MountedModule {
    const replacement = this.root.manifest.replacements.get(dependency.path);
    if (replacement?.kind === "module") return this.aliasSnapshot(dependency.path, replacement);

    if (replacement?.kind === "directory") {
      const local = this.localSnapshots.get(dependency.path);
      if (local instanceof CueError) throw local;

      return (
        local ??
        fail(
          "reference",
          `Unable to open CUE replacement ${replacement.directory} for ${dependency.path}`,
          replacement.span,
        )
      );
    }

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

  private directoryEntries(module: MountedModule, directory: string, span: Span): DirectoryEntries {
    const cached = module.entries.get(directory);
    if (cached !== undefined) return cached;

    const names = module.files.listFiles(directory) ?? [];
    this.budget.consume(span, names.length);
    const unique = [...new Set(names)];
    let hasCue = false;
    for (const name of unique) {
      this.budget.consume(span, 1 + Math.ceil(name.length / 32));
      if (/[/\\\0]/.test(name)) fail("unsupported", "Expected module host to list only file basenames", span);

      hasCue ||= name.endsWith(".cue");
    }

    const entries = { names: unique, hasCue, hasModuleMarker: names.includes("cue.mod") };
    module.entries.set(directory, entries);
    return entries;
  }

  private directoryFiles(module: MountedModule, directory: string, span: Span): readonly PackageFile[] {
    const cached = module.directories.get(directory);
    if (cached !== undefined) return cached;

    const files: PackageFile[] = [];
    const ordered = [...this.directoryEntries(module, directory, span).names].sort((left, right) => {
      this.budget.consume(span, stringOrderWork(left, right));
      return stringOrder(left, right);
    });
    for (const name of ordered) {
      if (!name.endsWith(".cue") || name.startsWith(".") || name.startsWith("_")) continue;

      const special = name.endsWith("_test.cue") || name.endsWith("_tool.cue");
      const path = directory === "." ? name : `${directory}/${name}`;
      const source = this.sourceFile(module, path);
      if (source === undefined) fail("reference", `Unable to read listed CUE source ${path}`, span);

      const tags = module === this.root ? this.tags : this.dependencyTags;
      const version = module === this.legacy ? undefined : module.manifest.language;
      const candidate = readModuleHeader(source, tags, this.budget, version, special && version !== undefined);
      if (candidate !== undefined) {
        files.push(special && candidate.source !== undefined ? { ...candidate, special: true } : candidate);
      }
    }

    module.directories.set(directory, files);
    return files;
  }

  private sourceFile(module: MountedModule, path: string): Source | undefined {
    if (module.sources.has(path)) return module.sources.get(path);

    const source = this.read(module.files, path, module.sourcePrefix);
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
    const leaf = this.directoryFiles(module, directory, span);
    if (packageName === undefined) {
      packageName = this.inferPackage(module, parts, leaf, span);
    } else {
      // An excluded named file still allows a qualified instance to inherit from its ancestors.
      if (!leaf.some((file) => file.name === packageName || file.excludedBy !== undefined)) return undefined;
    }

    if (packageName === undefined) return undefined;

    const identity = `${module.identity}:${directory}:${packageName}`;
    if (this.instances.has(identity)) return this.instances.get(identity);

    const sources: Source[] = [];
    for (const file of [...leaf, ...this.ancestorFiles(module, parts, span)]) {
      this.budget.consume(span);
      if (file.name === packageName && file.source !== undefined) sources.push(file.source);
    }

    if (sources.length === 0) {
      this.instances.set(identity, undefined);
      return undefined;
    }

    const value = { identity, sources, moduleLanguageVersion: module.manifest.language };
    this.instances.set(identity, value);
    this.owners.set(value, module);
    return value;
  }

  private inferPackage(
    module: MountedModule,
    parts: readonly string[],
    leaf: readonly PackageFile[],
    span: Span,
  ): string | undefined {
    const active = new Set(leaf.filter((file) => file.source !== undefined).map((file) => file.name));
    if (active.size === 0) return undefined;

    const names = new Set(active);
    const leafNames = new Set(leaf.map((file) => file.name));
    for (const file of this.ancestorFiles(module, parts, span)) {
      this.budget.consume(span);
      if (file.source !== undefined && leafNames.has(file.name)) names.add(file.name);
    }

    // An available path-implied name leaves selection to the leaf directory.
    const implied = parts.at(-1);
    const candidates = implied !== undefined && names.has(implied) ? active : names;
    if (candidates.size > 1) {
      const path = parts.length === 0 ? "." : parts.join("/");
      fail("conflict", `Several CUE packages in ${path}. Select a package name`, span);
    }

    return candidates.values().next().value;
  }

  private *ancestorFiles(module: MountedModule, parts: readonly string[], span: Span): Generator<PackageFile> {
    for (let size = parts.length; size > 0; size--) {
      const parent = size === 1 ? "." : parts.slice(0, size - 1).join("/");
      yield* this.directoryFiles(module, parent, span);
    }
  }

  private vendorBoundary(directory: string, root: string, span: Span): string {
    const cached = this.vendorBoundaries.get(directory);
    if (cached !== undefined) return cached;

    let parent = directory;
    let boundary = "";
    for (;;) {
      const marker = `${parent}/cue.mod`;
      this.budget.consume(span, 1 + Math.ceil(marker.length / 32));
      if (
        this.legacy.files.hasPath?.(marker) ??
        (this.directoryEntries(this.legacy, parent, span).hasModuleMarker ||
          this.directoryEntries(this.legacy, marker, span).names.length > 0)
      ) {
        boundary = parent;
        break;
      }

      if (parent === root) break;

      parent = parent.slice(0, parent.lastIndexOf("/"));
    }

    this.vendorBoundaries.set(directory, boundary);
    return boundary;
  }

  private vendoredInstance(
    { location, packageName }: ImportRequest,
    path: string,
    span: Span,
  ): ModulePackage | undefined {
    // Legacy packages retain the authored major as part of their identity.
    const identity = `local:${location}:${packageName}`;
    if (this.instances.has(identity)) return this.instances.get(identity);

    const sources: Source[] = [];
    const leafFiles = new Set<string>();
    const addFiles = (files: readonly PackageFile[], leaf: boolean) => {
      for (const file of files) {
        this.budget.consume(span);
        if (file.source === undefined) continue;

        if (file.name === packageName && file.special !== true) {
          sources.push(file.source);
          if (leaf) leafFiles.add(file.source.file);
        } else {
          this.budget.consume(span, 1 + Math.ceil(file.source.text.length / 32));
          parse(file.source.text, file.source.file);
        }
      }
    };
    const buckets = vendorRoots.map((root) => {
      const directory = `${root}/${path}`;
      const files = this.directoryFiles(this.legacy, directory, span);
      return { directory, files, root, boundary: this.vendorBoundary(directory, root, span) };
    });

    const inherit = buckets.some(({ boundary }) => boundary !== "");
    for (const { directory, files, root, boundary } of buckets) {
      addFiles(files, true);
      // A nested marker enables build-time ancestry across buckets. Discovery still uses leaf files.
      if (!inherit || !files.some((file) => file.name === packageName || file.excludedBy !== undefined)) continue;

      const stop = boundary === "" ? root : boundary;
      for (let parent = directory; parent !== stop; ) {
        parent = parent.slice(0, parent.lastIndexOf("/"));
        addFiles(this.directoryFiles(this.legacy, parent, span), false);
      }
    }

    if (leafFiles.size === 0) {
      this.instances.set(identity, undefined);
      return undefined;
    }

    const value = { identity, sources, leafFiles };
    this.instances.set(identity, value);
    this.owners.set(value, this.legacy);
    return value;
  }

  private resolve(request: ImportRequest, from: ModulePackage, span: Span): ModuleResolution | undefined {
    const importer = this.owners.get(from);
    if (importer === undefined) fail("reference", "Unknown importing CUE package instance", span);

    const [path, major] = request.location.split("@");
    if (path === undefined) return undefined;

    directoryParts(path, span);
    // A dependency's own defaults qualify the import if they identify a package.
    // A missing package leaves the original import for the root defaults to resolve.
    const contextual =
      major === undefined && importer !== this.root && importer !== this.legacy
        ? this.lookup(path, undefined, importer, span)
        : undefined;
    const location = contextual?.major === undefined ? this.lookup(path, major, this.root, span) : contextual;
    if (location === undefined) return undefined;

    const instance =
      "vendored" in location
        ? this.vendoredInstance(request, location.vendored, span)
        : this.packageInstance(location.module, location.parts, request.packageName, span);
    if (instance === undefined) return undefined;

    const qualified = contextual?.major;
    return { instance, request: qualified === undefined ? request : { ...request, location: `${path}@${qualified}` } };
  }

  private canonicalReplacementPath(path: string, span: Span): string {
    if (this.aliases.size === 0) return path;

    for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
      this.budget.consume(span, 1 + Math.ceil(end / 32));
      const original = this.aliases.get(path.slice(0, end));
      if (original === null) fail("unsupported", `Ambiguous CUE replacement import ${path}`, span);

      if (original !== undefined) return original + path.slice(end);
    }

    return path;
  }

  private lookup(
    path: string,
    major: string | undefined,
    importer: MountedModule,
    span: Span,
  ): PackageLocation | undefined {
    // The official loader tries the root requirements and legacy directories before expanding the graph.
    const roots = [this.root, ...this.root.manifest.dependencies];
    const hasVendor = vendorRoots.some((root) => this.hasCueFiles(this.legacy, `${root}/${path}`, span));
    const selected = this.findPackage(roots, path, major, importer, span, hasVendor);
    if (hasVendor) {
      if (selected !== undefined) {
        fail("conflict", `Ambiguous CUE package import ${path} in a module and legacy vendor directories`, span);
      }

      return { vendored: path };
    }

    return selected ?? this.findPackage((this.graph ??= this.selectDependencies()), path, major, importer, span);
  }

  private hasCueFiles(module: MountedModule, directory: string, span: Span): boolean {
    return this.directoryEntries(module, directory, span).hasCue;
  }

  private findPackage(
    candidates: Iterable<MountedModule | ModuleDependency>,
    path: string,
    major: string | undefined,
    importer: MountedModule,
    span: Span,
    hasVendor = false,
  ): { module: MountedModule; parts: string[]; major?: string } | undefined {
    let found: { module: MountedModule; parts: string[]; major?: string } | undefined;
    const omittedMajor = new Set<string>();
    for (const candidate of candidates) {
      this.budget.consume(span);
      const identity = "manifest" in candidate ? candidate.manifest : candidate;
      if (!("manifest" in candidate) && identity.path === this.root.manifest.path) continue;

      const { base } = identity;
      if (!(path === base || path.startsWith(`${base}/`))) continue;

      // A replacement-only entry supplies files without a version that could qualify a self-import.
      const unpinnedSelf =
        !("manifest" in candidate) &&
        candidate.version === "" &&
        importer !== this.root &&
        importer.manifest.path === identity.path;
      const selected = major ?? (unpinnedSelf ? undefined : importer.manifest.defaultMajors.get(base));
      if (selected === undefined) {
        if (!hasVendor && importer === this.root && omittedMajor.has(base)) {
          fail("conflict", `Multiple CUE major versions for ${base}. Select a major version`, span);
        }

        omittedMajor.add(base);
        continue;
      }

      if (selected !== identity.major) continue;

      const module = "manifest" in candidate ? candidate : this.dependencySnapshot(candidate);
      const directory = path === base ? "." : path.slice(base.length + 1);
      const parts = directoryParts(directory, span);
      if (this.nestedManifest(module, parts) !== undefined || !this.hasCueFiles(module, directory, span)) {
        continue;
      }

      if (found !== undefined) fail("conflict", `Ambiguous CUE package import ${path}`, span);

      const pinned = !("manifest" in candidate) && candidate.version !== "";
      found = { module, parts, ...(pinned ? { major: identity.major } : {}) };
    }

    return found;
  }
}

export function readModulePackages(host: ModuleHost, options: ModuleOptions): ModulePackages {
  return new ModuleReader(host).packages(options);
}
