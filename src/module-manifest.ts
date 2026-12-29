import { AnalysisContext, analyze } from "./analyze.js";
import { fail, present } from "./ast.js";
import type { CueFile, Declaration, Expr, Scalar, Span } from "./ast.js";
import { projectExport } from "./evaluate.js";
import type { ModuleLanguageVersion, Source } from "./load-package.js";
import { parse } from "./parser.js";
import type { Budget } from "./value.js";

export interface ModulePath {
  readonly base: string;
  readonly major: string;
  readonly path: string;
}

export interface ModuleDependency extends ModulePath {
  readonly version: string;
  readonly name: string;
  readonly default?: true;
  readonly span: Span;
}

export interface DirectoryReplacement {
  readonly kind: "directory";
  readonly directory: string;
  readonly span: Span;
}

export interface VersionedReplacement {
  readonly kind: "module";
  readonly target: ModulePath & { readonly version: string };
  readonly span: Span;
}

type ModuleReplacement = DirectoryReplacement | VersionedReplacement;

export interface ModuleManifest extends ModulePath {
  readonly language: ModuleLanguageVersion;
  readonly dependencies: readonly ModuleDependency[];
  readonly defaultMajors: ReadonlyMap<string, string>;
  readonly replacements: ReadonlyMap<string, ModuleReplacement>;
  readonly span: Span;
}

type ManifestValue = { readonly span: Span } & (
  | { readonly kind: "literal"; readonly value: Scalar }
  | { readonly kind: "struct"; readonly fields: ReadonlyMap<string, ManifestValue> }
  | { readonly kind: "list" }
);

function structFields(value: ManifestValue): ReadonlyMap<string, ManifestValue> {
  if (value.kind !== "struct") fail("type", "Expected a struct in the CUE module manifest", value.span);

  return value.fields;
}

function requiredField(fields: ReadonlyMap<string, ManifestValue>, name: string, span: Span): ManifestValue {
  return fields.get(name) ?? fail("required", `Missing CUE module field ${name}`, span);
}

function stringValue(value: ManifestValue): string {
  if (value.kind !== "literal" || typeof value.value !== "string") {
    fail("type", "Expected a CUE module string literal", value.span);
  }

  return value.value;
}

function modulePath(value: string, span: Span, inferredMajor = "v0"): ModulePath {
  const match = /^([^@]+)(?:@(v(?:0|[1-9][0-9]*)))?$/.exec(value);
  const base = match?.[1];
  if (
    base === undefined ||
    !present(base.split("/")[0]).includes(".") ||
    base.split("/").some((part) => !/^[a-z0-9]+(?:(?:[.]|__?|-+)[a-z0-9]+)*$/.test(part) || part === "cue.mod")
  ) {
    fail("unsupported", "Expected a supported absolute CUE module path", span);
  }

  const major = match?.[2] ?? inferredMajor;
  return { base, major, path: `${base}@${major}` };
}

const semanticVersion = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function readVersion(version: string, span: Span): string {
  const match = semanticVersion.exec(version);
  if (!match || match[4]?.split(".").some((part) => /^0[0-9]+$/.test(part)) === true) {
    fail("type", "Expected a canonical CUE module version", span);
  }

  return `v${present(match[1])}`;
}

export function compareModuleVersion(left: string, right: string): number {
  if (left === right) return 0;

  if (left === "") return -1;

  if (right === "") return 1;

  const l = present(semanticVersion.exec(left) ?? undefined);
  const r = present(semanticVersion.exec(right) ?? undefined);
  const digits = (a: string, b: string) => {
    if (a.length !== b.length) return a.length - b.length;

    if (a === b) return 0;

    return a < b ? -1 : 1;
  };
  for (let position = 1; position <= 3; position++) {
    const order = digits(present(l[position]), present(r[position]));
    if (order !== 0) return order;
  }

  if (l[4] === undefined) return 1;

  if (r[4] === undefined) return -1;

  const a = l[4].split(".");
  const b = r[4].split(".");
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const x = present(a[index]);
    const y = present(b[index]);
    if (x === y) continue;

    const xNumeric = /^[0-9]+$/.test(x);
    const yNumeric = /^[0-9]+$/.test(y);
    if (xNumeric && yNumeric) return digits(x, y);

    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;

    return x < y ? -1 : 1;
  }

  return a.length - b.length;
}

function checkNumericSign(text: string, span: Span, budget: Budget): void {
  // The parser folds signs. The data form permits one sign directly on a literal.
  budget.consume(span, Math.ceil((span.end - span.start) / 32));
  const trivia = /[ \t\r\n]+|\/\/[^\r\n]*/y;
  let offset = span.start + 1;
  trivia.lastIndex = offset;
  while (offset < span.end && trivia.test(text)) offset = trivia.lastIndex;

  const next = text[offset];
  if (next === "(" || next === "+" || next === "-") {
    fail("unsupported", "Expected a single signed numeric literal in CUE module data", span);
  }
}

function checkDataExpression(expr: Expr, text: string, budget: Budget): void {
  const { span } = expr;
  budget.consume(span);
  const first = text[span.start];
  if (first === "(") fail("unsupported", "Parenthesized expressions are not allowed in CUE module data", span);

  if (expr.kind === "literal") {
    if (first === "+" || first === "-") checkNumericSign(text, span, budget);

    return;
  }

  if (expr.kind === "bottom") return;

  if (expr.kind === "struct") {
    checkDataDeclarations(expr.declarations, text, budget);
    return;
  }

  if (expr.kind === "list" && expr.rest === undefined) {
    for (const item of expr.prefix) checkDataExpression(item, text, budget);
    return;
  }

  fail("unsupported", "Expected concrete data in CUE module manifest", span);
}

function checkDataDeclarations(declarations: readonly Declaration[], text: string, budget: Budget): void {
  for (const declaration of declarations) {
    budget.consume(declaration.span);
    if (
      declaration.kind === "field" ||
      (declaration.kind === "definition" && declaration.hiddenField === true) ||
      declaration.kind === "fileEmbedding" ||
      declaration.kind === "structEmbedding"
    ) {
      checkDataExpression(declaration.value, text, budget);
    } else {
      fail("unsupported", "Expected data fields or embeddings in CUE module manifest", declaration.span);
    }
  }
}

function evaluateData(file: CueFile, budget: Budget): ReadonlyMap<string, ManifestValue> {
  const { root } = analyze([file], new Map(), new AnalysisContext(budget));
  const manifest = projectExport<ManifestValue>(root, {
    scalar: (value, scalar) => ({ kind: "literal", value, span: present(scalar.sources[0]) }),
    list: (_items, _path, sources) => ({ kind: "list", span: present(sources[0]) }),
    struct: (entries, atom) => ({ kind: "struct", fields: new Map(entries), span: present(atom.sources[0]) }),
    signature: (value) => fail("unsupported", "CUE module data must resolve without alternatives", value.span),
  });
  return structFields(manifest);
}

function inheritedLanguage(version: ModuleLanguageVersion, span: Span): Declaration {
  const origin = version.span ?? span;

  return {
    kind: "field",
    name: "language",
    presence: "regular",
    quoted: false,
    span: origin,
    value: {
      kind: "struct",
      span: origin,
      declarations: [
        {
          kind: "field",
          name: "version",
          presence: "regular",
          quoted: false,
          span: origin,
          value: { kind: "literal", value: version.version, span: origin },
        },
      ],
    },
  };
}

function dataFields(
  source: Source,
  budget: Budget,
  fallback?: ModuleLanguageVersion,
): { fields: ReadonlyMap<string, ManifestValue>; span: Span } {
  const text = source.text.startsWith("\uFEFF") ? " " + source.text.slice(1) : source.text;
  const file = parse(text, source.file);
  const packageClause = /^package\b/.test(text.slice(file.span.start, file.span.start + 8));
  if (
    packageClause ||
    file.packageName !== undefined ||
    file.imports.length > 0 ||
    file.languageVersion !== undefined
  ) {
    fail("unsupported", "Expected standalone CUE module manifest data", file.span);
  }

  checkDataDeclarations(file.declarations, text, budget);
  let fields = evaluateData(file, budget);
  if (fallback !== undefined) {
    const language = fields.get("language");
    const version = language === undefined ? undefined : structFields(language).get("version");
    if (version === undefined || stringValue(version) === "") {
      // Like CUE, add the base version to authored data so optional constraints remain effective.
      fields = evaluateData(
        { ...file, declarations: [...file.declarations, inheritedLanguage(fallback, file.span)] },
        budget,
      );
    }
  }

  return { fields, span: file.span };
}

function readDependencies(
  identity: ModulePath,
  deps: ManifestValue | undefined,
  base?: ModuleManifest,
  legacyLocalSchema = false,
): Pick<ModuleManifest, "dependencies" | "defaultMajors" | "replacements"> {
  const dependencies: ModuleDependency[] = [];
  const paths = new Set<string>();
  const defaultMajors = new Map([[identity.base, identity.major]]);
  const inferred = new Map<string, string | undefined>();
  const directives = new Map<string, { readonly target: string; readonly span: Span }>();
  const original = new Map(base?.dependencies.map((dependency) => [dependency.name, dependency]));
  for (const [name, entry] of deps === undefined ? [] : structFields(deps)) {
    const fields = structFields(entry);
    const versionField = fields.get("v");
    const inherited = original.get(name);
    const version = versionField === undefined ? (inherited?.version ?? "") : stringValue(versionField);
    const versionSpan = versionField?.span ?? inherited?.span ?? entry.span;
    const major = versionField === undefined && version === "" ? undefined : readVersion(version, versionSpan);
    const path = modulePath(name, entry.span, major);
    if (paths.has(path.path)) fail("conflict", `Duplicate CUE dependency ${path.path}`, entry.span);

    paths.add(path.path);
    if (major !== undefined && major !== path.major) {
      fail("conflict", `CUE dependency version ${version} does not match ${path.path}`, versionSpan);
    }

    const defaultField = fields.get("default");
    const replaceField = base === undefined ? undefined : fields.get("replaceWith");
    if (legacyLocalSchema && replaceField !== undefined) {
      fail("unsupported", "CUE module replacements require a v0.17.0 manifest", replaceField.span);
    }

    if (legacyLocalSchema && versionField === undefined) {
      fail("required", "This CUE local manifest version requires explicit dependency pins", entry.span);
    }

    if (
      fields.size !==
      Number(versionField !== undefined) + Number(defaultField !== undefined) + Number(replaceField !== undefined)
    ) {
      fail("unsupported", `Unsupported CUE dependency metadata for ${path.path}`, entry.span);
    }

    const replacement = replaceField === undefined ? "" : stringValue(replaceField);
    if (replacement !== "") {
      const span = present(replaceField).span;
      directives.set(path.path, { target: replacement, span });
    }

    if (version === "" && replacement === "") {
      fail("required", `Missing CUE dependency version for ${path.path}`, versionSpan);
    }

    if (version === "" && !name.includes("@")) {
      fail("required", "A CUE replacement without a version requires an explicit module major", entry.span);
    }

    const preference = defaultField;
    if (preference !== undefined && (preference.kind !== "literal" || typeof preference.value !== "boolean")) {
      fail("type", "Expected a boolean CUE dependency default", preference.span);
    }

    const preferred = inherited?.default === true || (preference?.kind === "literal" && preference.value === true);
    inferred.set(path.base, inferred.has(path.base) || version === "" ? undefined : path.major);
    if (preferred) {
      if (defaultMajors.has(path.base)) {
        fail("conflict", `Multiple default versions for ${path.base}`, preference?.span ?? entry.span);
      }

      defaultMajors.set(path.base, major ?? "");
    }

    dependencies.push({ ...path, name, version, span: versionSpan, ...(preferred ? { default: true } : {}) });
  }

  const pins = new Map(dependencies.map((dependency) => [dependency.name, dependency]));
  const replacements = new Map<string, ModuleReplacement>();
  for (const [path, { target, span }] of directives) {
    replacements.set(path, resolveReplacement(target, span, pins, defaultMajors));
  }

  for (const [base, major] of inferred) {
    if (major !== undefined && !defaultMajors.has(base)) defaultMajors.set(base, major);
  }

  return { dependencies, defaultMajors, replacements };
}

function resolveReplacement(
  target: string,
  span: Span,
  pins: ReadonlyMap<string, ModuleDependency>,
  defaults: ReadonlyMap<string, string>,
): ModuleReplacement {
  if (target.includes("\0")) fail("syntax", "Invalid CUE replacement target", span);

  if (/^(?:[./]|[A-Za-z]:|\\[\\/][^\\/.][^\\/]*[\\/][^\\/.])/.test(target)) {
    return { kind: "directory", directory: target, span };
  }

  const separator = target.indexOf("@");
  const base = separator === -1 ? target : target.slice(0, separator);
  const identity = modulePath(base, span);
  const authored = separator === -1 ? undefined : target.slice(separator + 1);
  const fullVersion = authored !== undefined && !/^v(?:0|[1-9][0-9]*)$/.test(authored) ? authored : undefined;
  const major = fullVersion !== undefined ? readVersion(fullVersion, span) : (authored ?? defaults.get(base));
  if (major === undefined || major === "") {
    fail("required", `CUE replacement ${target} needs a major version or a declared default`, span);
  }

  const path = { ...identity, major, path: `${identity.base}@${major}` };
  const pinned = pins.get(path.path)?.version;
  const version = pinned === undefined || pinned === "" ? fullVersion : pinned;
  if (version === undefined) fail("required", `Missing version for CUE replacement module ${path.path}`, span);

  return { kind: "module", target: { ...path, version }, span };
}

function readLanguage(field: ManifestValue): ModuleLanguageVersion {
  const fields = structFields(field);
  const languageVersion = requiredField(fields, "version", field.span);
  if (fields.size !== 1) fail("unsupported", "Unknown CUE module language metadata", field.span);

  const span = languageVersion.span;
  const version = stringValue(languageVersion);
  readVersion(version, span);
  return { version, span };
}

function validateMetadata(fields: ReadonlyMap<string, ManifestValue>): void {
  const description = fields.get("description");
  if (description !== undefined) stringValue(description);

  const moduleSource = fields.get("source");
  if (moduleSource !== undefined) {
    const fields = structFields(moduleSource);
    const kind = requiredField(fields, "kind", moduleSource.span);
    if (fields.size !== 1 || !["git", "self"].includes(stringValue(kind))) {
      fail("unsupported", "Unsupported CUE module source metadata", moduleSource.span);
    }
  }

  const custom = fields.get("custom");
  if (custom !== undefined) {
    for (const entry of structFields(custom).values()) structFields(entry);
  }
}

export function readModuleManifest(source: Source, budget: Budget): ModuleManifest {
  const { fields, span } = dataFields(source, budget);
  for (const [name, field] of fields) {
    if (!["module", "language", "deps", "description", "source", "custom"].includes(name)) {
      fail("unsupported", `Unsupported CUE module field ${name}`, field.span);
    }
  }

  validateMetadata(fields);

  const module = requiredField(fields, "module", span);
  const identity = modulePath(stringValue(module), module.span);
  const language = readLanguage(requiredField(fields, "language", span));
  return { ...identity, language, ...readDependencies(identity, fields.get("deps")), span };
}

export function readLocalManifest(source: Source, base: ModuleManifest, budget: Budget): ModuleManifest {
  const { fields, span } = dataFields(source, budget, base.language);
  for (const [name, field] of fields) {
    if (!["module", "language", "deps", "description", "source", "custom"].includes(name)) {
      fail("unsupported", `Unsupported CUE local module field ${name}`, field.span);
    }
  }

  validateMetadata(fields);
  const module = fields.get("module");
  if (module !== undefined) {
    const name = stringValue(module);
    if (name !== "") {
      const identity = modulePath(name, module.span);
      if (identity.path !== base.path) {
        fail("conflict", `Expected CUE local module ${base.path}, got ${identity.path}`, module.span);
      }
    }
  }

  const language = requiredField(fields, "language", span);
  const declared = readLanguage(language);
  if (compareModuleVersion(declared.version, base.language.version) > 0) {
    fail(
      "unsupported",
      `CUE local module language ${declared.version} exceeds ${base.language.version}`,
      language.span,
    );
  }

  if (compareModuleVersion(declared.version, "v0.8.0-alpha.0") < 0) {
    fail("unsupported", "CUE local module language has no supported manifest schema", language.span);
  }

  const moduleSource = fields.get("source");
  if (moduleSource !== undefined && compareModuleVersion(declared.version, "v0.9.0-alpha.0") < 0) {
    fail("unsupported", "CUE source metadata requires a v0.9.0-alpha.0 manifest or later", moduleSource.span);
  }

  const legacyLocalSchema = compareModuleVersion(declared.version, "v0.17.0") < 0;
  return { ...base, ...readDependencies(base, fields.get("deps"), base, legacyLocalSchema) };
}
