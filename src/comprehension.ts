import { fail } from "./ast.js";
import type { Comprehension, Expr, Selector, Span } from "./ast.js";
import type { Budget } from "./value.js";

type KnownName = (name: string, span: Span) => boolean;

function checkSelectors(selectors: readonly Selector[], known: KnownName, budget: Budget): void {
  for (const selector of selectors) {
    budget.consume(selector.span);
    if ("index" in selector) {
      checkNames(selector.index, known, budget);
    } else if ("kind" in selector) {
      if (selector.start) {
        checkNames(selector.start, known, budget);
      }

      if (selector.end) {
        checkNames(selector.end, known, budget);
      }
    }
  }
}

export function checkComprehension(node: Comprehension, known: KnownName, budget: Budget): void {
  budget.consume(node.span);
  const locals = new Set<string>();
  const inScope: KnownName = (name, span) => locals.has(name) || known(name, span);
  for (const clause of node.clauses) {
    budget.consume(clause.span);
    switch (clause.kind) {
      case "if":
        checkNames(clause.condition, inScope, budget);
        break;
      case "for":
        checkNames(clause.source, inScope, budget);
        if (clause.key !== undefined) {
          locals.add(clause.key);
        }

        locals.add(clause.name);
        break;
      case "let":
        checkNames(clause.value, inScope, budget);
        locals.add(clause.name);
        break;
    }
  }

  // CUE resolves names even when a guard skips a body or an unused let is never evaluated.
  checkNames(node.body, inScope, budget);
}

export function checkNames(expr: Expr, known: KnownName, budget: Budget, allowDefault = false): void {
  budget.consume(expr.span);
  switch (expr.kind) {
    case "literal":
    case "primitive":
    case "bottom":
      return;
    case "reference":
      if (!known(expr.name, expr.span)) {
        fail("reference", `Unknown CUE name ${expr.name}`, expr.span);
      }

      checkSelectors(expr.selectors ?? [], known, budget);
      return;
    case "selection":
      checkNames(expr.value, known, budget);
      checkSelectors(expr.selectors, known, budget);
      return;
    case "struct": {
      const fields = new Set<string>();
      for (const declaration of expr.declarations) {
        budget.consume(declaration.span);
        if (declaration.kind === "definition" || (declaration.kind === "field" && !declaration.quoted)) {
          fields.add(declaration.name);
        }
      }

      const inStruct: KnownName = (name, span) => fields.has(name) || known(name, span);
      for (const declaration of expr.declarations) {
        if (declaration.kind === "comprehension") {
          checkComprehension(declaration, inStruct, budget);
          continue;
        }

        if (declaration.kind === "dynamicField") {
          checkNames(declaration.label, inStruct, budget);
        }

        const binding = declaration.kind === "pattern" ? declaration.binding : undefined;
        const inValue: KnownName =
          binding === undefined ? inStruct : (name, span) => name === binding.name || inStruct(name, span);
        checkNames(declaration.value, inValue, budget);
      }

      return;
    }
    case "list":
    case "comprehensionList":
      for (const item of expr.prefix) {
        if (item.kind === "comprehension") {
          checkComprehension(item, known, budget);
        } else {
          checkNames(item, known, budget);
        }
      }

      if (expr.rest) {
        checkNames(expr.rest, known, budget);
      }

      return;
    case "embeddingGroup":
    case "and":
    case "or":
    case "logicalAnd":
    case "logicalOr":
      for (const term of expr.values) {
        checkNames(term, known, budget, expr.kind === "or");
      }

      return;
    case "default":
      if (!allowDefault) {
        fail("unsupported", "Default markers must be immediate disjunction alternatives", expr.span);
      }

      checkNames(expr.value, known, budget);
      return;
    case "call":
      checkNames(expr.callee, known, budget);
      for (const argument of expr.arguments) {
        checkNames(argument, known, budget);
      }

      return;
    case "builtin":
      if (expr.predeclared !== true) {
        // A file import can shadow a builtin and count as a lexical use.
        known(expr.name, expr.span);
      }

      for (const argument of expr.arguments) {
        checkNames(argument, known, budget);
      }

      return;
    case "not":
    case "sign":
    case "close":
      checkNames(expr.value, known, budget);
      return;
    case "arithmetic":
    case "comparison":
      checkNames(expr.first, known, budget);
      for (const term of expr.terms) {
        checkNames(term.value, known, budget);
      }

      return;
    case "integerArithmetic":
      checkNames(expr.left, known, budget);
      checkNames(expr.right, known, budget);
      return;
    case "bound":
      if (typeof expr.value !== "number") {
        checkNames(expr.value, known, budget);
      }

      return;
    case "regex":
      if (typeof expr.pattern !== "string") {
        checkNames(expr.pattern, known, budget);
      }

      return;
    case "interpolation":
      for (const part of expr.parts) {
        if (typeof part !== "string") {
          checkNames(part, known, budget);
        }
      }
  }
}
