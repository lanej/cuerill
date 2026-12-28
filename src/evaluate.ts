import { CueError, limits, present } from "./ast.js";
import type { Diagnostic, ErrorCode, Path, Scalar, Span } from "./ast.js";
import { resolveDeferred } from "./deferred.js";
import { sameListLength, violatesPresentListLength } from "./list-length.js";
import { authoredStringOrder } from "./string-list-order.js";
import { sameStringLimit } from "./ordering.js";
import { sameStringTests } from "./string-tests.js";
import { authoredMembership, authoredUniqueness, sameListNeedles } from "./list-equality.js";
import { matchesList, sameListMatches } from "./list-match.js";
import {
  Budget,
  invalidDefinition,
  presentOperandBranches,
  recursiveBody,
  sameDefinitions,
  sameFieldReference,
} from "./value.js";
import type { Atom, Choice, Limit } from "./value.js";

export type Json = Scalar | Json[] | { [key: string]: Json };

export function issue(code: ErrorCode, message: string, path: Path, sources: readonly Span[]): CueError {
  return new CueError({ code, message, path, sources });
}

function encode(value: Json): string {
  if (Array.isArray(value)) {
    return "[" + value.map(encode).join(",") + "]";
  }

  if (value !== null && typeof value === "object") {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + encode(present(value[key])))
        .join(",") +
      "}"
    );
  }

  return JSON.stringify(value);
}

function sameLimit(left: Limit | undefined, right: Limit | undefined): boolean {
  return left === right || (left !== undefined && right?.value === left.value && right.inclusive === left.inclusive);
}

class Exporter {
  private remaining: number = limits.work;
  private characters = 0;

  fromChoice(value: Choice, path: Path): Json {
    if (--this.remaining < 0 || path.length > limits.depth) {
      throw issue("limit", "CUE export work limit exceeded", path, value.sources);
    }

    if (value.branches.length === 0) {
      throw issue("conflict", "Incompatible CUE constraints", path, value.sources);
    }

    if (
      value.branches.length > 1 &&
      (value.unresolvedDefaults === true ||
        value.unresolvedListDefaults === true ||
        value.patternDefaults === "ambiguous")
    ) {
      const first = present(value.branches[0]);
      if (
        first.kind === "scalar" &&
        "literal" in first &&
        value.branches.every((branch) => this.sameAtom(first, branch, path))
      ) {
        return this.fromAtom(first, path);
      }

      let message = "Pattern defaults across unresolved alternatives require branch-local evaluation";
      if (value.unresolvedListDefaults === true) {
        message = "A list restored by a later conjunct requires reevaluating inherited defaults";
      } else if (value.unresolvedDefaults === true) {
        message = "Nested defaults on the right of an unresolved conjunction require branch-local evaluation";
      }

      throw issue("unsupported", message, path, value.sources);
    }

    const candidates = presentOperandBranches(value, (units = 1) => {
      this.remaining -= units;
      if (this.remaining < 0) throw issue("limit", "CUE export work limit exceeded", path, value.sources);
    });
    if (candidates.length === 0) {
      throw issue("conflict", "No CUE alternative satisfies its list length bounds", path, value.sources);
    }

    if (candidates.length === 1) {
      return this.fromAtom(present(candidates[0]), path);
    }
    // Even when one candidate is concrete, another incomplete candidate can
    // still take precedence in CUE. Do not pick the first candidate that exports.

    const exported = candidates.map((candidate) => this.fromAtom(candidate, path));
    const first = present(exported[0]);
    const canonical = encode(first);
    if (exported.every((candidate) => encode(candidate) === canonical)) {
      const firstAtom = present(candidates[0]);
      if (candidates.every((candidate) => this.sameAtom(firstAtom, candidate, path))) {
        return first;
      }

      throw issue(
        "unsupported",
        "Cannot establish equivalence of disjunctions with the same exported value",
        path,
        value.sources,
      );
    }

    throw issue("incomplete", "Disjunction does not resolve to a single concrete value", path, value.sources);
  }

  private sameChoice(left: Choice, right: Choice, path: Path): boolean {
    return (
      left === right ||
      (left.branches.length === right.branches.length &&
        left.unresolvedDefaults === right.unresolvedDefaults &&
        left.unresolvedListDefaults === right.unresolvedListDefaults &&
        left.patternDefaults === right.patternDefaults &&
        left.branches.every((atom, index) => {
          const other = present(right.branches[index]);

          return (
            (left.defaults?.includes(atom) ?? false) === (right.defaults?.includes(other) ?? false) &&
            (left.pendingListDefaults?.includes(atom) ?? false) ===
              (right.pendingListDefaults?.includes(other) ?? false) &&
            this.sameAtom(atom, other, path)
          );
        }))
    );
  }

  private sameAtom(left: Atom, right: Atom, path: Path): boolean {
    if (--this.remaining < 0 || path.length > limits.depth) {
      throw issue("limit", "CUE export work limit exceeded", path, left.sources);
    }

    if (left === right) {
      return true;
    }

    if (left.kind === "recursive") return right.kind === "recursive" && left.definition === right.definition;

    if (left.kind === "scalar" && right.kind === "scalar") {
      if ("literal" in left || "literal" in right) {
        return left.type === right.type && left.literal === right.literal;
      }

      const spend = (units: number) => {
        this.remaining -= units;
        if (this.remaining < 0) throw issue("limit", "CUE export work limit exceeded", path, left.sources);
      };

      return (
        left.type === right.type &&
        sameLimit(left.lower, right.lower) &&
        sameLimit(left.upper, right.upper) &&
        sameStringLimit(left.stringLower, right.stringLower, spend) &&
        sameStringLimit(left.stringUpper, right.stringUpper, spend) &&
        sameStringTests(left.stringTests, right.stringTests, spend) &&
        left.regex?.length === right.regex?.length &&
        (left.regex?.every((regex, index) => regex.expression.source === right.regex?.[index]?.expression.source) ??
          true)
      );
    }

    // Optional fields and unresolved nested choices can distinguish otherwise
    // identical JSON projections. Pattern and tail constraints describe additions.
    if (left.kind === "struct" && right.kind === "struct") {
      if (
        left.closed !== right.closed ||
        left.fields.size !== right.fields.size ||
        !sameDefinitions(left, right, (a, b) => {
          if (--this.remaining < 0) throw issue("limit", "CUE export work limit exceeded", path, left.sources);

          return this.sameChoice(a, b, path);
        }) ||
        left.labelRules !== right.labelRules ||
        left.labelClosures !== right.labelClosures
      ) {
        return false;
      }

      for (const [key, field] of left.fields) {
        const other = right.fields.get(key);
        if (
          other?.presence !== field.presence ||
          field.references?.length !== other.references?.length ||
          !(
            field.references?.every((ref, index) => {
              const counterpart = present(present(other.references)[index]);

              return sameFieldReference(ref, counterpart);
            }) ?? true
          ) ||
          !this.sameChoice(field.value, other.value, [...path, key])
        ) {
          return false;
        }
      }
      return true;
    }

    if (left.kind === "list" && right.kind === "list") {
      return (
        (left.rest === undefined) === (right.rest === undefined) &&
        sameListLength(left.lengthBounds, right.lengthBounds) &&
        left.uniqueItems === right.uniqueItems &&
        left.sortedStrings === right.sortedStrings &&
        sameListMatches(left.matches, right.matches, (a, b) => {
          this.remaining--;
          if (this.remaining < 0) throw issue("limit", "CUE export work limit exceeded", path, left.sources);

          return this.sameChoice(a, b, path);
        }) &&
        sameListNeedles(left.contains, right.contains, (units) => {
          this.remaining -= units;
          if (this.remaining < 0) throw issue("limit", "CUE export work limit exceeded", path, left.sources);
        }) &&
        left.prefix.length === right.prefix.length &&
        left.prefix.every((item, index) => this.sameChoice(item, present(right.prefix[index]), [...path, index]))
      );
    }

    return false;
  }

  private fromAtom(atom: Atom, path: Path): Json {
    switch (atom.kind) {
      case "recursive":
        return this.fromChoice(recursiveBody(atom), path);
      case "scalar":
        if ("literal" in atom) {
          if (typeof atom.literal === "string") {
            this.characters += atom.literal.length;
          }

          if (this.characters > limits.source) {
            throw issue("limit", "CUE export text limit exceeded", path, atom.sources);
          }

          return atom.literal;
        }

        throw issue("incomplete", "Cannot export an unconstrained value", path, atom.sources);
      case "list": {
        if (atom.lengthBounds?.withoutShape === true) {
          throw issue("incomplete", "A list constraint needs a list value", path, atom.sources);
        }

        if (violatesPresentListLength(atom)) {
          throw issue("conflict", "List length does not satisfy its CUE bounds", path, atom.sources);
        }

        if (atom.contains !== undefined) {
          const result = authoredMembership(atom, atom.contains, (units) => (this.remaining -= units) >= 0);
          if (result === "missing") {
            throw issue("conflict", "List does not contain every required value", path, atom.sources);
          }

          if (result === "incomplete") {
            throw issue("incomplete", "List membership needs a concrete scalar argument", path, atom.sources);
          }

          if (result === "limit") {
            throw issue("limit", "CUE membership work limit exceeded", path, atom.sources);
          }

          if (result === "unknown") {
            throw issue("unsupported", "Cannot establish equality for one or more list items", path, atom.sources);
          }
        }

        if (atom.matches !== undefined) {
          const span = present(atom.sources[0]);
          const budget = new Budget((units) => {
            this.remaining -= units;
            if (this.remaining < 0) throw issue("limit", "CUE list matching work limit exceeded", path, atom.sources);
          });
          if (atom.matches.some((requirement) => !matchesList(atom.prefix, requirement, budget, span, path.length))) {
            throw issue("conflict", "List does not have the required number of schema matches", path, atom.sources);
          }
        }

        if (atom.sortedStrings === true) {
          const order = authoredStringOrder(atom, (units) => (this.remaining -= units) >= 0);
          if (order.kind === "limit") {
            throw issue("limit", "CUE string ordering work limit exceeded", path, atom.sources);
          }

          if (order.kind === "descending") {
            throw issue("conflict", "List strings must be sorted", [...path, order.index], atom.sources);
          }

          if (order.kind === "type") {
            throw issue("type", "Expected a string in the sorted list", [...path, order.index], atom.sources);
          }

          if (order.kind === "incomplete") {
            throw issue(
              "incomplete",
              "Sorted list items must resolve to strings",
              [...path, order.index],
              atom.sources,
            );
          }
        }

        if (atom.uniqueItems === true) {
          const result = authoredUniqueness(atom, (units) => (this.remaining -= units) >= 0);
          if (result.kind === "duplicate") {
            throw issue("conflict", "List items must be unique", [...path, result.index], atom.sources);
          }

          if (result.kind === "limit") {
            throw issue("limit", "CUE uniqueness work limit exceeded", path, atom.sources);
          }

          if (result.kind === "unknown") {
            try {
              atom.prefix.forEach((item, index) => this.fromChoice(item, [...path, index]));
            } catch (error) {
              if (!(error instanceof CueError) || error.diagnostic.code !== "incomplete") throw error;
            }

            throw issue("unsupported", "Cannot establish uniqueness of the authored list items", path, atom.sources);
          }
        }

        return atom.prefix.map((item, index) => this.fromChoice(item, [...path, index]));
      }
      case "struct": {
        if (atom.definitions !== undefined) {
          const budget = new Budget((units) => {
            this.remaining -= units;
            if (this.remaining < 0) throw issue("limit", "CUE export work limit exceeded", path, atom.sources);
          });
          const invalid = invalidDefinition(atom, budget, path.length);
          if (invalid) {
            throw issue("conflict", "Incompatible CUE definition", [...path, invalid[0]], invalid[1].sources);
          }
        }

        const entries: [string, Json][] = [];
        for (const [key, field] of atom.fields) {
          if (field.presence === "optional") {
            continue;
          }

          if (field.presence === "required") {
            throw issue("required", "Required field has no value", [...path, key], field.value.sources);
          }

          this.characters += key.length;
          if (this.characters > limits.source) {
            throw issue("limit", "CUE export text limit exceeded", path, atom.sources);
          }

          entries.push([key, this.fromChoice(field.value, [...path, key])]);
        }
        const object: { [key: string]: Json } = Object.fromEntries(entries);
        Object.setPrototypeOf(object, null);
        return object;
      }
    }
  }
}

export type Evaluation =
  | { readonly ok: true; readonly value: Json }
  | { readonly ok: false; readonly error: Diagnostic };

export function evaluate(value: Choice, deferred = false): Evaluation {
  try {
    return { ok: true, value: new Exporter().fromChoice(deferred ? resolveDeferred(value) : value, []) };
  } catch (error) {
    if (error instanceof CueError) {
      return { ok: false, error: error.diagnostic };
    }

    throw error;
  }
}

export function exportJson(value: Choice, deferred = false): string {
  return encode(new Exporter().fromChoice(deferred ? resolveDeferred(value) : value, []));
}
