import { fail, present } from "./ast.js";
import type { Declaration, Expr, Span } from "./ast.js";
import type { ModuleLanguageVersion, Source } from "./load-package.js";
import { parse } from "./parser.js";

export interface ModulePath {
  readonly base: string;
  readonly major: string;
  readonly path: string;
}

export interface ModuleDependency extends ModulePath {
  readonly version: string;
  readonly span: Span;
}

export interface ModuleManifest extends ModulePath {
  readonly language: ModuleLanguageVersion;
  readonly dependencies: readonly ModuleDependency[];
  readonly defaultMajors: ReadonlyMap<string, string>;
  readonly span: Span;
}

type Field = Extract<Declaration, { kind: "field" }>;

function manifestFields(declarations: readonly Declaration[]): ReadonlyMap<string, Field> {
  const fields = new Map<string, Field>();
  for (const declaration of declarations) {
    if (declaration.kind !== "field" || declaration.presence !== "regular") {
      fail("unsupported", "Expected concrete CUE module manifest fields", declaration.span);
    }

    if (fields.has(declaration.name)) {
      fail(
        "unsupported",
        `Repeated CUE module field ${declaration.name} requires manifest unification`,
        declaration.span,
      );
    }

    fields.set(declaration.name, declaration);
  }

  return fields;
}

function structFields(field: Field): ReadonlyMap<string, Field> {
  if (field.value.kind !== "struct") fail("type", `Expected a struct for CUE module field ${field.name}`, field.span);

  return manifestFields(field.value.declarations);
}

function requiredField(fields: ReadonlyMap<string, Field>, name: string, span: Span): Field {
  return fields.get(name) ?? fail("required", `Missing CUE module field ${name}`, span);
}

function stringValue(value: Expr): string {
  if (value.kind !== "literal" || typeof value.value !== "string") {
    fail("type", "Expected a CUE module string literal", value.span);
  }

  return value.value;
}

function modulePath(value: string, span: Span): ModulePath {
  const match = /^([^@]+)(?:@(v(?:0|[1-9][0-9]*)))?$/.exec(value);
  const base = match?.[1];
  if (
    base === undefined ||
    !present(base.split("/")[0]).includes(".") ||
    base.split("/").some((part) => !/^[a-z0-9]+(?:(?:[.]|__?|-+)[a-z0-9]+)*$/.test(part) || part === "cue.mod")
  ) {
    fail("unsupported", "Expected a supported absolute CUE module path", span);
  }

  const major = match?.[2] ?? "v0";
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

export function readModuleManifest(source: Source): ModuleManifest {
  const file = parse(source.text, source.file);
  if (file.packageName !== undefined || file.imports.length > 0 || file.languageVersion !== undefined) {
    fail("unsupported", "Expected standalone CUE module manifest data", file.span);
  }

  const fields = manifestFields(file.declarations);
  for (const [name, field] of fields) {
    if (!["module", "language", "deps", "description", "source", "custom"].includes(name)) {
      fail("unsupported", `Unsupported CUE module field ${name}`, field.span);
    }
  }

  const description = fields.get("description");
  if (description !== undefined) stringValue(description.value);

  const moduleSource = fields.get("source");
  if (moduleSource !== undefined) {
    const fields = structFields(moduleSource);
    const kind = requiredField(fields, "kind", moduleSource.span);
    if (fields.size !== 1 || !["git", "self"].includes(stringValue(kind.value))) {
      fail("unsupported", "Unsupported CUE module source metadata", moduleSource.span);
    }
  }

  const custom = fields.get("custom");
  if (custom !== undefined) {
    for (const entry of structFields(custom).values()) structFields(entry);
  }

  const module = requiredField(fields, "module", file.span);
  const identity = modulePath(stringValue(module.value), module.value.span);
  const languageField = requiredField(fields, "language", file.span);
  const languageFields = structFields(languageField);
  const languageVersion = requiredField(languageFields, "version", languageField.span);
  if (languageFields.size !== 1) fail("unsupported", "Unknown CUE module language metadata", languageField.span);

  const version = stringValue(languageVersion.value);
  readVersion(version, languageVersion.value.span);
  const deps = fields.get("deps");
  const dependencies: ModuleDependency[] = [];
  const paths = new Set<string>();
  const defaultMajors = new Map([[identity.base, identity.major]]);
  const inferred = new Map<string, string | undefined>();
  if (deps !== undefined) {
    for (const [name, entry] of structFields(deps)) {
      const path = modulePath(name, entry.span);
      if (paths.has(path.path)) fail("conflict", `Duplicate CUE dependency ${path.path}`, entry.span);

      paths.add(path.path);
      const fields = structFields(entry);
      const versionField = requiredField(fields, "v", entry.span);
      const version = stringValue(versionField.value);
      if (readVersion(version, versionField.value.span) !== path.major) {
        fail("conflict", `CUE dependency version ${version} does not match ${path.path}`, versionField.value.span);
      }

      const defaultField = fields.get("default");
      if (fields.size !== (defaultField === undefined ? 1 : 2)) {
        fail("unsupported", `Unsupported CUE dependency metadata for ${path.path}`, entry.span);
      }

      inferred.set(path.base, inferred.has(path.base) ? undefined : path.major);
      if (defaultField !== undefined) {
        const value = defaultField.value;
        if (value.kind !== "literal" || typeof value.value !== "boolean") {
          fail("type", "Expected a boolean CUE dependency default", value.span);
        }

        if (value.value) {
          if (defaultMajors.has(path.base)) {
            fail("conflict", `Multiple default versions for ${path.base}`, defaultField.span);
          }

          defaultMajors.set(path.base, path.major);
        }
      }

      dependencies.push({ ...path, version, span: versionField.value.span });
    }
  }

  for (const [base, major] of inferred) {
    if (major !== undefined && !defaultMajors.has(base)) defaultMajors.set(base, major);
  }

  return {
    ...identity,
    language: { version, span: languageVersion.value.span },
    dependencies,
    defaultMajors,
    span: file.span,
  };
}
