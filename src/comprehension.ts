import { CueBytes } from "./bytes.js";
import { isNumeric } from "./numeric.js";
import { predeclaredType } from "./predeclared.js";
import { fail, limits } from "./ast.js";
import type { Comprehension, Declaration, Expr, Selector, Span } from "./ast.js";
import type { Budget } from "./value.js";

type KnownName = (name: string, span: Span, use?: boolean) => boolean | "field" | "let" | "comprehension";

export function hasExplicitClose(expr: Expr, budget: Budget): boolean {
  budget.consume(expr.span);
  const closed = (child: Expr) => hasExplicitClose(child, budget);
  switch (expr.kind) {
    case "close":
      return true;
    case "struct":
      return expr.declarations.some((declaration) => {
        budget.consume(declaration.span);
        if (declaration.kind === "comprehension") return closed(declaration.body);

        return declaration.kind !== "ellipsis" && closed(declaration.value);
      });
    case "list":
      return expr.prefix.some(closed) || (expr.rest !== undefined && closed(expr.rest));
    case "comprehensionList":
      return (
        expr.prefix.some((item) => closed(item.kind === "comprehension" ? item.body : item)) ||
        (expr.rest !== undefined && closed(expr.rest))
      );
    case "and":
    case "or":
    case "logicalAnd":
    case "logicalOr":
    case "embeddingGroup":
      return expr.values.some(closed);
    case "selection":
    case "default":
    case "not":
    case "sign":
      return closed(expr.value);
    case "call":
    case "builtin":
      return expr.arguments.some(closed);
    case "interpolation":
    case "byteInterpolation":
      return expr.parts.some((part) => typeof part === "object" && !(part instanceof CueBytes) && closed(part));
    case "comparison":
    case "arithmetic":
      return closed(expr.first) || expr.terms.some(({ value }) => closed(value));
    case "integerArithmetic":
      return closed(expr.left) || closed(expr.right);
    case "bound":
      return !isNumeric(expr.value) && closed(expr.value);
    case "regex":
      return typeof expr.pattern === "object" && closed(expr.pattern);
    case "literal":
    case "reference":
    case "primitive":
    case "bottom":
      return false;
  }
}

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
  const inScope: KnownName = (name, span, use) => (locals.has(name) ? "comprehension" : known(name, span, use));
  const bind = (name: string, span: Span) => {
    if (known(name, span, false) === "let") {
      fail("reference", `CUE comprehension binding ${name} conflicts with a let`, span);
    }

    locals.add(name);
  };
  for (const clause of node.clauses) {
    budget.consume(clause.span);
    switch (clause.kind) {
      case "if":
        checkNames(clause.condition, inScope, budget);
        break;
      case "for":
        checkNames(clause.source, inScope, budget);
        if (clause.key !== undefined) {
          bind(clause.key, clause.span);
        }

        bind(clause.name, clause.span);
        break;
      case "let":
        checkNames(clause.value, inScope, budget);
        bind(clause.name, clause.span);
        break;
    }
  }

  // CUE resolves names even when a guard skips a body or an unused let is never evaluated.
  checkNames(node.body, inScope, budget);
}

export function checkDeclarations(declarations: readonly Declaration[], known: KnownName, budget: Budget): void {
  const fields = new Set<string>();
  const bindings = new Map<string, Extract<Declaration, { kind: "let" }>>();
  const used = new Set<string>();
  const dependencies = new Map<string, Set<string>>();
  for (const declaration of declarations) {
    budget.consume(declaration.span);
    if (declaration.kind === "let") {
      if (bindings.has(declaration.name)) {
        fail("reference", `CUE let ${declaration.name} redeclared in the same scope`, declaration.span);
      }

      bindings.set(declaration.name, declaration);
    } else if (declaration.kind === "definition" || (declaration.kind === "field" && !declaration.quoted)) {
      fields.add(declaration.name);
    }
  }

  const lookup = (name: string, span: Span, use = true, excluded?: string) => {
    if (name !== excluded && bindings.has(name)) {
      if (use) {
        used.add(name);
        if (excluded !== undefined) dependencies.get(excluded)?.add(name);
      }

      return "let";
    }

    return fields.has(name) ? "field" : known(name, span, use);
  };
  const inScope: KnownName = (name, span, use) => lookup(name, span, use);
  for (const declaration of declarations) {
    if (declaration.kind === "ellipsis") continue;

    if (declaration.kind === "let") {
      const { name, span, value } = declaration;
      const enclosing = known(name, span, false);
      if (fields.has(name) || enclosing === "field" || enclosing === "comprehension") {
        fail("reference", `CUE let ${name} conflicts with a field, import, or comprehension binding`, span);
      }

      const inInitializer: KnownName = (candidate, at, use) => lookup(candidate, at, use, name);
      dependencies.set(name, new Set());
      checkNames(value, inInitializer, budget);
      continue;
    }

    if (declaration.kind === "comprehension") {
      checkComprehension(declaration, inScope, budget);
      continue;
    }

    if (
      declaration.kind === "field" &&
      !declaration.quoted &&
      known(declaration.name, declaration.span, false) === "let"
    ) {
      fail("reference", `CUE field ${declaration.name} conflicts with a let`, declaration.span);
    }

    if (declaration.kind === "dynamicField") {
      checkNames(declaration.label, inScope, budget);
    }

    const binding = declaration.kind === "pattern" ? declaration.binding : undefined;
    const inValue: KnownName =
      binding === undefined ? inScope : (name, span, use) => name === binding.name || inScope(name, span, use);
    checkNames(declaration.value, inValue, budget);
  }

  for (const [name, declaration] of bindings) {
    if (!used.has(name)) fail("reference", `Unused CUE let ${name}`, declaration.span);
  }

  if (bindings.size === 0) return;

  const active = new Set<string>();
  const checked = new Set<string>();
  const visit = (name: string, span: Span): void => {
    budget.consume(span);
    if (checked.has(name)) return;

    if (active.has(name)) fail("cycle", `Cyclic CUE let ${name}`, span);

    if (active.size >= limits.depth) fail("limit", "CUE let dependency depth limit exceeded", span);

    active.add(name);
    for (const dependency of dependencies.get(name) ?? []) {
      visit(dependency, span);
    }
    active.delete(name);
    checked.add(name);
  };
  for (const [name, declaration] of bindings) {
    visit(name, declaration.span);
  }
}

export function checkNames(expr: Expr, known: KnownName, budget: Budget, allowDefault = false): void {
  budget.consume(expr.span);
  switch (expr.kind) {
    case "literal":
    case "primitive":
    case "bottom":
      return;
    case "reference":
      if (known(expr.name, expr.span) === false && (expr.selectors !== undefined || !predeclaredType(expr.name))) {
        fail("reference", `Unknown CUE name ${expr.name}`, expr.span);
      }

      checkSelectors(expr.selectors ?? [], known, budget);
      return;
    case "selection":
      checkNames(expr.value, known, budget);
      checkSelectors(expr.selectors, known, budget);
      return;
    case "struct":
      checkDeclarations(expr.declarations, known, budget);
      return;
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
      if (!isNumeric(expr.value)) {
        checkNames(expr.value, known, budget);
      }

      return;
    case "regex":
      if (typeof expr.pattern !== "string") {
        checkNames(expr.pattern, known, budget);
      }

      return;
    case "interpolation":
    case "byteInterpolation":
      for (const part of expr.parts) {
        if (typeof part !== "string" && !(part instanceof CueBytes)) {
          checkNames(part, known, budget);
        }
      }
  }
}
