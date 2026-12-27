// src/ast.ts
class CueError extends Error {
  diagnostic;
  constructor(diagnostic) {
    const span = diagnostic.sources[0];
    super(span ? `${span.file}:${span.line.toString()}:${span.column.toString()}: ${diagnostic.message}` : diagnostic.message);
    this.diagnostic = diagnostic;
    this.name = "CueError";
  }
}
function fail(code, message, source) {
  throw new CueError({ code, message, sources: [source], path: [] });
}
const limits = {
  files: 64,
  source: 1e6,
  tokens: 1e5,
  depth: 96,
  alternatives: 128,
  work: 250000,
  string: 1e6
};
const hasNativeWellFormed = typeof String.prototype.isWellFormed === "function";
function wellFormed(value) {
  if (hasNativeWellFormed) {
    return value.isWellFormed();
  }
  for (let index = 0;index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 55296 && unit <= 57343) {
      const next = value.charCodeAt(++index);
      if (unit >= 56320 || !(next >= 56320 && next <= 57343)) {
        return false;
      }
    }
  }
  return true;
}
function present(value) {
  if (value === undefined) {
    throw Error("Invalid internal CUE model");
  }
  return value;
}

// src/regex.ts
const escape = String.raw`\\(?:x\{[0-9A-Fa-f]{1,6}\}|[dDtnr.\-+*?()\[\]{}|^$\\])`;
const inClass = String.raw`(?:${escape}|[^\[\]\\\r\n])`;
const atom = String.raw`(?:\[(?:${inClass})+\]|${escape}|[^.[\]\\+*?(){}|^$\r\n])`;
const term = new RegExp(String.raw`(${atom})([+*?]|\{[0-9]{1,3}\})?`, "uy");
const domainNamePattern = String.raw`^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*$`;
function asciiAtom(token) {
  if (token.startsWith("[")) {
    return !token.startsWith("[^") && !token.includes("\\") && /^[ -~]+$/.test(token);
  }
  return token === "\\d" || /^[ -~]$/.test(token);
}
function compileRegex(pattern, span) {
  const anchored = pattern.startsWith("^") && pattern.endsWith("$");
  const body = anchored ? pattern.slice(1, -1) : pattern;
  let asciiOnly = anchored;
  let jsPattern = pattern;
  if (pattern.length > 512) {
    fail("limit", "CUE regex exceeds 512 code units", span);
  }
  if (pattern !== domainNamePattern) {
    let offset = 0;
    let variable = 0;
    let count = 0;
    let jsBody = "";
    while (offset < body.length) {
      term.lastIndex = offset;
      const match = term.exec(body);
      if (!match || /^\[\^?\]$/.test(present(match[1]))) {
        fail("unsupported", "Unsupported RE2 expression", span);
      }
      const token = present(match[1]);
      const suffix = match[2];
      asciiOnly &&= asciiAtom(token);
      offset = term.lastIndex;
      count++;
      if (suffix?.startsWith("{0") === true && suffix.length > 3) {
        jsBody += token + "\\{" + suffix.slice(1, -1) + "\\}";
      } else {
        jsBody += match[0];
        if (suffix !== undefined && !suffix.startsWith("{")) {
          variable++;
        }
      }
    }
    if (variable > 1 || !anchored && (variable > 0 || count > 1)) {
      fail("unsupported", "Regular expression is outside the bounded RE2 subset", span);
    }
    jsPattern = anchored ? "^" + jsBody + "$" : jsBody;
  }
  try {
    const translated = jsPattern.replace(/\\(x\{([0-9A-Fa-f]+)\}|.)/gu, (raw, _escape, cp) => cp !== undefined ? "\\u{" + cp + "}" : raw);
    return { expression: new RegExp(translated, "u"), asciiOnly };
  } catch {
    fail("unsupported", "Invalid or unsupported RE2 expression", span);
  }
}

// src/value.ts
class Budget {
  remaining = limits.work;
  consume(span) {
    if (--this.remaining < 0) {
      fail("limit", "CUE semantic work limit exceeded", span);
    }
  }
}
function choice(atom) {
  return { branches: [atom], sources: atom.sources };
}
function conflict(value) {
  throw new CueError({ code: "conflict", message: "Incompatible CUE constraints", path: [], sources: value.sources });
}
function isNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}
function acceptsScalar(value, scalar) {
  switch (scalar.type) {
    case "string":
      if (typeof value !== "string") {
        return false;
      }
      break;
    case "bool":
      if (typeof value !== "boolean") {
        return false;
      }
      break;
    case "null":
      if (value !== null) {
        return false;
      }
      break;
    case "number":
      if (!isNumber(value)) {
        return false;
      }
      break;
    case "int":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        return false;
      }
      break;
    case "float":
      if (!isNumber(value) || Number.isInteger(value)) {
        return false;
      }
      break;
    case "any":
      break;
  }
  return satisfiesRefinements(value, scalar);
}
function satisfiesRefinements(value, scalar) {
  if ("literal" in scalar && scalar.literal !== value) {
    return false;
  }
  if (typeof value === "number") {
    if (scalar.lower && (value < scalar.lower.value || value === scalar.lower.value && !scalar.lower.inclusive)) {
      return false;
    }
    if (scalar.upper && (value > scalar.upper.value || value === scalar.upper.value && !scalar.upper.inclusive)) {
      return false;
    }
  }
  return !scalar.regex || typeof value === "string" && scalar.regex.every((regex) => regex.expression.test(value));
}
function bound(op, value, span) {
  const limit = { value, inclusive: op.length === 2 };
  return {
    kind: "scalar",
    type: "number",
    sources: [span],
    ...op.startsWith("<") ? { upper: limit } : { lower: limit }
  };
}
function moreRestrictive(first, second, higher) {
  if (!first || !second) {
    return first ?? second;
  }
  if (first.value === second.value) {
    return first.inclusive ? second : first;
  }
  return first.value > second.value === higher ? first : second;
}
function literalOf(a, b) {
  if ("literal" in a) {
    return { literal: a.literal };
  }
  if ("literal" in b) {
    return { literal: b.literal };
  }
  return {};
}
function scalarMeet(a, b, sources) {
  let type;
  if (a.type === b.type || b.type === "any") {
    type = a.type;
  } else if (a.type === "any") {
    type = b.type;
  } else if (a.type === "number" && (b.type === "int" || b.type === "float")) {
    type = b.type;
  } else if (b.type === "number" && (a.type === "int" || a.type === "float")) {
    type = a.type;
  } else {
    return;
  }
  if ("literal" in a && "literal" in b && a.literal !== b.literal) {
    return;
  }
  const lower = moreRestrictive(a.lower, b.lower, true);
  const upper = moreRestrictive(a.upper, b.upper, false);
  if (lower && upper) {
    if (type === "int") {
      const min = lower.inclusive ? Math.ceil(lower.value) : Math.floor(lower.value) + 1;
      const max = upper.inclusive ? Math.floor(upper.value) : Math.ceil(upper.value) - 1;
      if (min > max) {
        return;
      }
    } else if (lower.value > upper.value || lower.value === upper.value && (!lower.inclusive || !upper.inclusive)) {
      return;
    }
  }
  const regex = a.regex && b.regex ? [...new Set([...a.regex, ...b.regex])] : a.regex ?? b.regex;
  const result = {
    kind: "scalar",
    type,
    sources,
    ...literalOf(a, b),
    ...lower ? { lower } : {},
    ...upper ? { upper } : {},
    ...regex ? { regex } : {}
  };
  if ("literal" in result && !satisfiesRefinements(result.literal, result)) {
    return;
  }
  return result;
}
function withPresence(a, b) {
  if (a === "regular" || b === "regular") {
    return "regular";
  }
  if (a === "required" || b === "required") {
    return "required";
  }
  return "optional";
}
function structMeet(a, b, sources, budget, depth) {
  const fields = new Map;
  for (const key of new Set([...a.fields.keys(), ...b.fields.keys()])) {
    const left = a.fields.get(key);
    const right = b.fields.get(key);
    const field = left ?? right;
    if (!field) {
      continue;
    }
    const presence = left && right ? withPresence(left.presence, right.presence) : field.presence;
    const va = left?.value ?? a.pattern;
    const vb = right?.value ?? b.pattern;
    if (!va && a.closed || !vb && b.closed) {
      if (presence === "regular") {
        return;
      }
      fields.set(key, { presence, value: { branches: [], sources: field.value.sources } });
      continue;
    }
    const value = va && vb ? meet(va, vb, budget, depth + 1) : field.value;
    if (value.branches.length === 0 && presence === "regular") {
      return;
    }
    const references = left?.references && right?.references ? [...left.references, ...right.references] : left?.references ?? right?.references;
    fields.set(key, { presence, value, ...references ? { references } : {} });
  }
  let pattern;
  if (a.pattern && b.pattern) {
    pattern = meet(a.pattern, b.pattern, budget, depth + 1);
  } else if (!a.closed && !b.closed) {
    pattern = a.pattern ?? b.pattern;
  } else if (a.closed && !b.closed) {
    pattern = a.pattern;
  } else if (b.closed && !a.closed) {
    pattern = b.pattern;
  }
  return { kind: "struct", fields, pattern, closed: a.closed || b.closed, sources };
}
function listMeet(a, b, sources, budget, depth) {
  const length = Math.max(a.prefix.length, b.prefix.length);
  if (!a.rest && a.prefix.length !== length || !b.rest && b.prefix.length !== length) {
    return;
  }
  const prefix = [];
  for (let index = 0;index < length; index++) {
    const left = a.prefix[index] ?? a.rest;
    const right = b.prefix[index] ?? b.rest;
    if (!left || !right) {
      return;
    }
    const item = meet(left, right, budget, depth + 1);
    if (item.branches.length === 0) {
      return;
    }
    prefix.push(item);
  }
  const rest = a.rest && b.rest ? meet(a.rest, b.rest, budget, depth + 1) : undefined;
  return { kind: "list", prefix, rest, sources };
}
function joinSources(a, b) {
  return [...new Set([...a, ...b])].slice(0, 16);
}
function meetAtom(a, b, budget, depth) {
  if (a === b) {
    return a;
  }
  if (a.kind === "scalar" && a.type === "any") {
    return b;
  }
  if (b.kind === "scalar" && b.type === "any") {
    return a;
  }
  const sources = joinSources(a.sources, b.sources);
  if (a.kind === "scalar" && b.kind === "scalar") {
    return scalarMeet(a, b, sources);
  }
  if (a.kind === "struct" && b.kind === "struct") {
    return structMeet(a, b, sources, budget, depth);
  }
  if (a.kind === "list" && b.kind === "list") {
    return listMeet(a, b, sources, budget, depth);
  }
  return;
}
function viable(atom, budget, depth = 0) {
  const span = present(atom.sources[0]);
  budget.consume(span);
  if (depth > limits.depth) {
    fail("limit", "CUE value nesting limit exceeded", span);
  }
  if (atom.kind === "struct") {
    for (const field of atom.fields.values()) {
      if (field.presence !== "optional" && !field.value.branches.some((branch) => viable(branch, budget, depth + 1))) {
        return false;
      }
    }
  }
  if (atom.kind === "list") {
    return atom.prefix.every((item) => item.branches.some((branch) => viable(branch, budget, depth + 1)));
  }
  return true;
}
function meet(a, b, budget, depth = 0) {
  if (a === b) {
    return a;
  }
  const sources = joinSources(a.sources, b.sources);
  const branches = [];
  const span = present(sources[0]);
  if (depth > limits.depth) {
    fail("limit", "CUE unification nesting limit exceeded", span);
  }
  if (a.branches.length * b.branches.length > limits.alternatives) {
    fail("limit", "CUE disjunction product exceeds the alternative limit", span);
  }
  const hasAlternatives = a.branches.length > 1 || b.branches.length > 1;
  const preferences = [];
  let leftSurvives = false;
  let rightSurvives = false;
  for (const left of a.branches) {
    for (const right of b.branches) {
      budget.consume(span);
      const result = meetAtom(left, right, budget, depth);
      if (!result || hasAlternatives && !viable(result, budget, depth)) {
        continue;
      }
      if (a.defaults || b.defaults) {
        const branch = { ...result };
        const leftPreferred = a.defaults?.includes(left) ?? false;
        const rightPreferred = b.defaults?.includes(right) ?? false;
        leftSurvives ||= leftPreferred || (a.lastMarked?.includes(left) ?? false);
        rightSurvives ||= rightPreferred;
        preferences.push({ result: branch, left: leftPreferred, right: rightPreferred });
        branches.push(branch);
      } else {
        branches.push(result);
      }
    }
  }
  const unresolved = a.unresolvedDefaults === true || b.unresolvedDefaults === true || a.branches.length > 1 && b.nestedDefaults === true;
  const combined = { sources, branches, ...unresolved ? { unresolvedDefaults: true } : {} };
  if (!leftSurvives && !rightSurvives) {
    return combined;
  }
  const defaults = preferences.filter(({ left, right }) => (!leftSurvives || left) && (!rightSurvives || right)).map(({ result }) => result);
  const lastMarked = preferences.filter(({ right }) => right).map(({ result }) => result);
  return { ...combined, defaults, lastMarked };
}

// src/analyze.ts
function declarationsByName(declarations) {
  const grouped = new Map;
  for (const declaration of declarations) {
    const existing = grouped.get(declaration.name);
    if (existing) {
      existing.push(declaration);
    } else {
      grouped.set(declaration.name, [declaration]);
    }
  }
  return grouped;
}
function fieldScope(declarations, closed, parent, owner) {
  const fields = declarations.filter((declaration) => declaration.kind === "field");
  return {
    parent,
    owner,
    closed,
    groups: declarationsByName(fields),
    names: new Set(fields.filter((field) => !field.quoted).map((field) => field.name)),
    hasEmbeddings: declarations.some((declaration) => declaration.kind === "embedding"),
    fields: new Map
  };
}

class Analyzer {
  declarations;
  span;
  budget = new Budget;
  closed = new Map;
  structOperands = new WeakSet;
  shallowClosed = new WeakSet;
  active = new Set;
  scopes = new WeakMap;
  definitions = new Map;
  defDecls;
  root;
  deferred = false;
  constructor(declarations, span) {
    this.declarations = declarations;
    this.span = span;
    this.defDecls = declarationsByName(declarations.filter((d) => d.kind === "definition"));
    this.root = fieldScope(declarations, false);
  }
  model() {
    for (const [name, declarations] of this.defDecls) {
      const value = this.definition(name, present(declarations[0]).span);
      if (!value.branches.some((atom) => viable(atom, this.budget))) {
        conflict(value);
      }
    }
    const root = this.struct(this.declarations, this.root, this.span);
    return { root: choice(root), fields: root.fields, definitions: this.definitions, deferred: this.deferred };
  }
  resolve(binding, name, span, get) {
    if (this.active.has(binding)) {
      fail("cycle", `Cyclic CUE reference ${name}`, span);
    }
    if (this.active.size >= limits.depth) {
      fail("limit", "CUE reference depth limit exceeded", span);
    }
    this.active.add(binding);
    try {
      return get();
    } finally {
      this.active.delete(binding);
    }
  }
  definition(name, span) {
    const cached = this.definitions.get(name);
    if (cached) {
      return cached;
    }
    const declarations = this.defDecls.get(name);
    if (!declarations) {
      fail("reference", `Unknown CUE definition ${name}`, span);
    }
    return this.resolve(declarations, name, span, () => {
      let result = this.expr(present(declarations[0]).value, true, this.root, declarations);
      for (const declaration of declarations.slice(1)) {
        result = this.meet(result, this.expr(declaration.value, true, this.root, declarations));
      }
      result = this.close(result, 0);
      this.definitions.set(name, result);
      return result;
    });
  }
  field(scope, name, span) {
    const cached = scope.fields.get(name);
    if (cached) {
      return cached;
    }
    const declarations = scope.groups.get(name);
    if (!declarations) {
      fail("reference", `Unknown CUE field ${name}`, span);
    }
    return this.resolve(declarations, name, span, () => {
      const first = present(declarations[0]);
      let presence = first.presence;
      const references = [];
      let value = this.fieldConstraint(first, scope, declarations, references);
      for (const declaration of declarations.slice(1)) {
        presence = withPresence(presence, declaration.presence);
        value = this.meet(value, this.fieldConstraint(declaration, scope, declarations, references));
      }
      const result = { presence, value, ...references.length > 0 ? { references } : {} };
      scope.fields.set(name, result);
      return result;
    });
  }
  fieldConstraint(declaration, scope, owner, references) {
    const expr = declaration.value;
    if (expr.kind === "reference" && declaration.presence === "regular" && scope.parent !== undefined) {
      const target = this.sibling(expr, scope);
      if (target) {
        const known = scope.groups.has(target.name) ? this.field(scope, target.name, target.span) : undefined;
        const literal = known?.value.branches[0];
        if (known?.presence === "regular" && known.references === undefined && known.value.branches.length === 1 && literal?.kind === "scalar" && "literal" in literal) {
          return known.value;
        }
        this.deferred = true;
        references.push(target);
        return choice({ kind: "scalar", type: "any", sources: [expr.span] });
      }
    }
    return this.expr(expr, scope.closed, scope, owner);
  }
  sibling(expr, scope) {
    const { name, selectors, span } = expr;
    if (selectors === undefined) {
      return scope.names.has(name) ? { name, span } : undefined;
    }
    if (selectors.length !== 1 || scope.owner === undefined || name.startsWith("#")) {
      return;
    }
    const owner = this.lexicalScope(scope, name, span).groups.get(name);
    return owner === scope.owner ? selectors[0] : undefined;
  }
  structScope(expr, parent, closed, owner) {
    const existing = this.scopes.get(expr);
    if (existing) {
      return existing;
    }
    const scope = fieldScope(expr.declarations, closed, parent, owner);
    this.scopes.set(expr, scope);
    return scope;
  }
  findLexicalScope(start, name, span) {
    for (let scope = start;scope; scope = scope.parent) {
      this.budget.consume(span);
      if (scope.names.has(name)) {
        return scope;
      }
    }
    return;
  }
  lexicalScope(start, name, span) {
    return this.findLexicalScope(start, name, span) ?? fail("reference", `Unknown CUE field ${name}`, span);
  }
  declaredChild(expr, parent, closed, label, owner) {
    if (expr?.kind !== "struct") {
      return;
    }
    const scope = this.structScope(expr, parent, closed, owner);
    if (scope.groups.has(label.name)) {
      this.budget.consume(label.span);
      return scope;
    }
    if (!scope.hasEmbeddings) {
      fail("reference", `Unknown CUE field ${label.name}`, label.span);
    }
    return;
  }
  fieldSelection(owner, name, span, selectors, start) {
    let scope = owner;
    let label = { name, span };
    let index = start;
    for (;index < selectors.length; index++) {
      const group = scope.groups.get(label.name);
      const declaration = group?.length === 1 ? group[0] : undefined;
      const next = present(selectors[index]);
      const child = this.declaredChild(declaration?.presence === "regular" ? declaration.value : undefined, scope, scope.closed, next, group);
      if (!child) {
        break;
      }
      scope = child;
      label = next;
    }
    const binding = scope.groups.get(label.name);
    if (index < selectors.length && binding && this.active.has(binding)) {
      fail("unsupported", "Selecting from a CUE field still being unified is unsupported", label.span);
    }
    return this.select(this.field(scope, label.name, label.span), selectors, index);
  }
  select(initial, selectors, start) {
    let field = initial;
    for (let index = start;index < selectors.length; index++) {
      const { name, span } = present(selectors[index]);
      this.budget.consume(span);
      const atom = field.value.branches[0];
      if (field.presence !== "regular" || field.value.branches.length !== 1 || atom?.kind !== "struct") {
        fail("unsupported", "A CUE field selector requires an unambiguous regular struct", span);
      }
      const next = atom.fields.get(name);
      if (!next) {
        fail("reference", `Unknown CUE field ${name}`, span);
      }
      field = next;
    }
    return field;
  }
  reference(expr, scope, allowStruct = false) {
    const { name, span, selectors } = expr;
    if (name.startsWith("#") && selectors === undefined) {
      return this.definition(name, span);
    }
    let field;
    let packageField = false;
    if (name.startsWith("#")) {
      const group = this.defDecls.get(name);
      const declaration = group?.length === 1 ? group[0] : undefined;
      const path = present(selectors);
      const first = present(path[0]);
      const scope = this.declaredChild(declaration?.value, this.root, true, first, group);
      if (!scope && group && this.active.has(group)) {
        fail("unsupported", "Selecting from a CUE definition still being unified is unsupported", span);
      }
      field = scope ? this.fieldSelection(scope, first.name, first.span, path, 1) : this.select({ presence: "regular", value: this.definition(name, span) }, path, 0);
    } else {
      const origin = this.lexicalScope(scope, name, span);
      packageField = origin === this.root;
      field = this.fieldSelection(origin, name, span, selectors ?? [], 0);
    }
    const atom = field.value.branches[0];
    const concreteScalar = atom?.kind === "scalar" && "literal" in atom;
    const singleStruct = allowStruct && selectors === undefined && atom?.kind === "struct";
    if (singleStruct && !packageField) {
      fail("unsupported", "close() requires an unqualified package field for struct references", span);
    }
    if (field.presence !== "regular" || field.references !== undefined || field.value.branches.length !== 1 || !concreteScalar && !singleStruct) {
      fail("unsupported", "A CUE field reference must resolve to a concrete regular scalar", span);
    }
    return field.value;
  }
  struct(declarations, scope, span) {
    const fields = new Map;
    let pattern;
    for (const declaration of declarations) {
      if (declaration.kind === "definition" && scope.parent !== undefined) {
        fail("unsupported", "Nested definitions are unsupported", declaration.span);
      }
      if (declaration.kind === "pattern") {
        if (pattern || declarations.length !== 1) {
          fail("unsupported", "Only a standalone [string] pattern is supported", declaration.span);
        }
        pattern = this.expr(declaration.value, scope.closed, scope);
      }
      if (declaration.kind === "embedding") {
        if (scope.parent === undefined || !scope.closed) {
          fail("unsupported", "Embedding requires a closed struct definition", declaration.span);
        }
        const value = this.definition(declaration.name, declaration.span);
        const atom = value.branches[0];
        if (value.branches.length !== 1 || atom?.kind !== "struct" || atom.pattern) {
          fail("unsupported", "Embedding requires an unambiguous named struct with explicit fields", declaration.span);
        }
        for (const [name, field] of atom.fields) {
          if (fields.has(name)) {
            fail("unsupported", "Overlapping embedded fields are unsupported", declaration.span);
          }
          fields.set(name, this.shallowClosed.has(value) ? { ...field, value: this.close(field.value, 1) } : field);
        }
      }
    }
    for (const [name, group] of scope.groups) {
      const first = present(group[0]);
      if (fields.has(name)) {
        fail("unsupported", "Overlapping embedded fields are unsupported", first.span);
      }
      fields.set(name, this.field(scope, name, first.span));
    }
    return { kind: "struct", fields, pattern, closed: false, sources: [span] };
  }
  *conjuncts(expressions) {
    for (const expr of expressions) {
      if (expr.kind === "and") {
        yield* this.conjuncts(expr.values);
      } else {
        yield expr;
      }
    }
  }
  structOperand(atom) {
    const value = choice(atom);
    this.structOperands.add(value);
    return value;
  }
  meet(left, right) {
    const result = meet(left, right, this.budget);
    if (this.structOperands.has(left) && this.structOperands.has(right)) {
      this.structOperands.add(result);
    }
    if (this.shallowClosed.has(left) || this.shallowClosed.has(right)) {
      this.shallowClosed.add(result);
    }
    return result;
  }
  closeStruct(expr, closed, scope, owner) {
    if (this.findLexicalScope(scope, "close", expr.span)) {
      fail("unsupported", "Cannot call a field that shadows the close builtin", expr.span);
    }
    const value = this.expr(expr.value, closed, scope, owner, true);
    if (value.branches.length === 0) {
      return value;
    }
    if (value.branches.every((atom) => atom.kind === "list" || atom.kind === "scalar" && atom.type !== "any")) {
      return { branches: [], sources: joinSources([expr.span], value.sources) };
    }
    const atom = present(value.branches[0]);
    if (!this.structOperands.has(value) || value.branches.length !== 1 || atom.kind !== "struct") {
      fail("unsupported", "close() requires a single struct from literals, conjunctions, or package field references", expr.span);
    }
    const result = this.structOperand({ ...atom, closed: true, sources: joinSources([expr.span], atom.sources) });
    this.shallowClosed.add(result);
    return result;
  }
  close(value, depth) {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      fail("limit", "CUE closure nesting limit exceeded", span);
    }
    if (depth === 0 && this.shallowClosed.has(value)) {
      this.structOperands.delete(value);
      return value;
    }
    const existing = this.closed.get(value);
    if (existing) {
      return existing;
    }
    const mapped = new Map;
    for (const atom of value.branches) {
      let closed = atom;
      if (atom.kind === "struct") {
        const fields = new Map;
        for (const [name, field] of atom.fields) {
          fields.set(name, { ...field, value: this.close(field.value, depth + 1) });
        }
        const pattern = atom.pattern && this.close(atom.pattern, depth + 1);
        closed = { ...atom, fields, pattern, closed: true };
      }
      if (atom.kind === "list") {
        const prefix = atom.prefix.map((item) => this.close(item, depth + 1));
        const rest = atom.rest && this.close(atom.rest, depth + 1);
        closed = { ...atom, prefix, rest };
      }
      mapped.set(atom, closed);
    }
    const result = {
      ...value,
      branches: [...mapped.values()],
      ...value.defaults ? { defaults: value.defaults.map((atom) => present(mapped.get(atom))) } : {},
      ...value.lastMarked ? { lastMarked: value.lastMarked.map((atom) => present(mapped.get(atom))) } : {}
    };
    this.closed.set(value, result);
    this.closed.set(result, result);
    return result;
  }
  expr(expr, closed, scope, owner, allowStructReference = false) {
    this.budget.consume(expr.span);
    const sources = [expr.span];
    switch (expr.kind) {
      case "literal": {
        const value = expr.value;
        let type = expr.decimal === true ? "float" : "int";
        if (value === null) {
          type = "null";
        } else if (typeof value === "boolean") {
          type = "bool";
        } else if (typeof value === "string") {
          type = "string";
        }
        return choice({ kind: "scalar", type, literal: value, sources });
      }
      case "primitive":
        return choice({ kind: "scalar", type: expr.type === "_" ? "any" : expr.type, sources });
      case "bound":
        return choice(bound(expr.op, expr.value, expr.span));
      case "regex":
        return choice({ kind: "scalar", type: "string", regex: [compileRegex(expr.pattern, expr.span)], sources });
      case "reference":
        return this.reference(expr, scope, allowStructReference);
      case "struct":
        return this.structOperand(this.struct(expr.declarations, this.structScope(expr, scope, closed, owner), expr.span));
      case "close":
        return this.closeStruct(expr, closed, scope, owner);
      case "list":
        return choice({
          kind: "list",
          sources,
          prefix: expr.prefix.map((item) => this.expr(item, closed, scope)),
          rest: expr.rest ? this.expr(expr.rest, closed, scope) : undefined
        });
      case "default":
        return fail("unsupported", "Default markers must be immediate disjunction alternatives", expr.span);
      case "and": {
        const conjuncts = this.conjuncts(expr.values);
        const first = conjuncts.next();
        if (first.done === true) {
          return fail("syntax", "Expected a CUE conjunct", expr.span);
        }
        let result = this.expr(first.value, closed, scope, owner, allowStructReference);
        for (const operand of conjuncts) {
          result = this.meet(result, this.expr(operand, closed, scope, owner, allowStructReference));
        }
        return result;
      }
      case "or": {
        const branches = [];
        const defaults = [];
        const hasMarks = expr.values.some((operand) => operand.kind === "default");
        let nested = false;
        let unresolved = false;
        for (const operand of expr.values) {
          const marked = operand.kind === "default";
          const value = this.expr(marked ? operand.value : operand, closed, scope);
          const surviving = value.branches.filter((atom) => viable(atom, this.budget));
          branches.push(...surviving);
          const inherited = value.branches.length > 1 ? value.defaults : undefined;
          unresolved ||= surviving.length > 0 && value.unresolvedDefaults === true;
          if (marked || !hasMarks && inherited !== undefined) {
            nested ||= inherited !== undefined;
            defaults.push(...(inherited ?? surviving).filter((atom) => surviving.includes(atom)));
          }
          if (branches.length > limits.alternatives) {
            fail("limit", "Too many disjunction alternatives", expr.span);
          }
        }
        return {
          branches,
          sources,
          ...defaults.length > 0 ? { defaults } : {},
          ...nested ? { nestedDefaults: true } : {},
          ...unresolved ? { unresolvedDefaults: true } : {}
        };
      }
    }
  }
}
function analyze(files) {
  const first = files[0];
  if (!first) {
    throw new RangeError("At least one CUE source file is required");
  }
  const declarations = [];
  for (const file of files) {
    if (file.packageName !== first.packageName || files.length > 1 && file.packageName === undefined) {
      fail("unsupported", "Composition requires files from a single named CUE package", file.span);
    }
    declarations.push(...file.declarations);
  }
  const model = new Analyzer(declarations, first.span).model();
  if (model.root.branches.length === 0) {
    conflict(model.root);
  }
  return model;
}

// src/deferred.ts
function reject(code, message, path, sources) {
  throw new CueError({ code, message, path, sources });
}

class DeferredFields {
  requireConcrete;
  budget = new Budget;
  cache = new WeakMap;
  constructor(requireConcrete) {
    this.requireConcrete = requireConcrete;
  }
  resolve(value, path, depth = 0) {
    const span = present(value.sources[0]);
    this.budget.consume(span);
    if (depth > limits.depth) {
      return reject("limit", "CUE deferred reference nesting limit exceeded", path, value.sources);
    }
    const cached = this.cache.get(value);
    if (cached) {
      return cached;
    }
    const branches = value.branches.map((atom) => this.atom(atom, path, depth));
    let result = value;
    if (branches.some((atom, i) => atom !== value.branches[i])) {
      if (branches.length > 1) {
        return reject("unsupported", "Deferred references inside unresolved structural alternatives are unsupported", path, value.sources);
      }
      result = { ...value, branches, ...value.defaults?.length === 1 ? { defaults: branches } : {} };
    }
    this.cache.set(value, result);
    return result;
  }
  atom(atom, path, depth) {
    switch (atom.kind) {
      case "scalar":
        return atom;
      case "struct":
        return this.struct(atom, path, depth);
      case "list": {
        const prefix = atom.prefix.map((item, index) => this.resolve(item, [...path, index], depth + 1));
        const rest = this.requireConcrete && atom.rest ? this.resolve(atom.rest, [...path, prefix.length], depth + 1) : atom.rest;
        return prefix.some((item, index) => item !== atom.prefix[index]) || rest !== atom.rest ? { ...atom, prefix, rest } : atom;
      }
    }
  }
  struct(atom, path, depth) {
    const resolved = new Map;
    const active = new Set;
    const resolveField = (name, field) => {
      const cached = resolved.get(name);
      if (cached) {
        return cached;
      }
      const at = [...path, name];
      const sources = field.value.sources;
      const reference = field.references?.[0];
      if (active.has(name)) {
        return reject("cycle", "Cyclic CUE sibling reference", at, sources);
      }
      if (active.size + depth + 1 > limits.depth) {
        return reject("limit", "CUE sibling reference depth limit exceeded", at, sources);
      }
      active.add(name);
      let value = this.resolve(field.value, at, depth + active.size);
      if (reference) {
        if (field.references.length !== 1 || value.branches.length > 1) {
          return reject("unsupported", "Deferred sibling references require a single source and no destination disjunction", at, [reference.span]);
        }
        const target = atom.fields.get(reference.name);
        if (target === undefined || target.presence !== "regular") {
          return reject("incomplete", `CUE sibling field ${reference.name} has no supplied value`, at, [
            reference.span
          ]);
        }
        const binding = resolveField(reference.name, target).value;
        if (binding.branches.some((branch) => branch.kind !== "scalar")) {
          return reject("unsupported", "Deferred sibling references require a scalar source", at, [reference.span]);
        }
        const source = binding.branches[0];
        if (this.requireConcrete && (binding.branches.length !== 1 || source === undefined || !("literal" in source))) {
          return reject("unsupported", "Deferred sibling references need a concrete source for compilation or type generation", at, [reference.span]);
        }
        value = meet(binding, value, this.budget, depth);
      }
      active.delete(name);
      const result = reference || value !== field.value ? { presence: field.presence, value } : field;
      resolved.set(name, result);
      return result;
    };
    const fields = new Map;
    let changed = false;
    for (const [name, field] of atom.fields) {
      const result = this.requireConcrete || field.presence === "regular" ? resolveField(name, field) : field;
      fields.set(name, result);
      changed ||= result !== field;
    }
    const pattern = this.requireConcrete && atom.pattern ? this.resolve(atom.pattern, path, depth + 1) : atom.pattern;
    return changed || pattern !== atom.pattern ? { ...atom, fields, pattern } : atom;
  }
}
function resolveDeferred(value, requireConcrete = false) {
  return new DeferredFields(requireConcrete).resolve(value, []);
}

// src/evaluate.ts
function issue(code, message, path, sources) {
  return new CueError({ code, message, path, sources });
}
function encode(value) {
  if (Array.isArray(value)) {
    return "[" + value.map(encode).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + encode(present(value[key]))).join(",") + "}";
  }
  return JSON.stringify(value);
}
function sameLimit(left, right) {
  return left === right || left !== undefined && right?.value === left.value && right.inclusive === left.inclusive;
}

class Exporter {
  remaining = limits.work;
  characters = 0;
  fromChoice(value, path) {
    if (--this.remaining < 0 || path.length > limits.depth) {
      throw issue("limit", "CUE export work limit exceeded", path, value.sources);
    }
    if (value.branches.length === 0) {
      throw issue("conflict", "Incompatible CUE constraints", path, value.sources);
    }
    if (value.unresolvedDefaults === true && value.branches.length > 1) {
      throw issue("unsupported", "Nested defaults on the right of an unresolved conjunction require branch-local evaluation", path, value.sources);
    }
    const candidates = value.defaults && value.defaults.length > 0 ? value.defaults : value.branches;
    if (candidates.length === 1) {
      return this.fromAtom(present(candidates[0]), path);
    }
    const exported = candidates.map((candidate) => this.fromAtom(candidate, path));
    const first = present(exported[0]);
    const canonical = encode(first);
    if (exported.every((candidate) => encode(candidate) === canonical)) {
      const firstAtom = present(candidates[0]);
      if (candidates.every((candidate) => this.sameAtom(firstAtom, candidate, path))) {
        return first;
      }
      throw issue("unsupported", "Cannot establish equivalence of disjunctions with the same exported value", path, value.sources);
    }
    throw issue("incomplete", "Disjunction does not resolve to a single concrete value", path, value.sources);
  }
  sameChoice(left, right, path) {
    return left === right || left.branches.length === right.branches.length && left.unresolvedDefaults === right.unresolvedDefaults && left.branches.every((atom, index) => {
      const other = present(right.branches[index]);
      return (left.defaults?.includes(atom) ?? false) === (right.defaults?.includes(other) ?? false) && this.sameAtom(atom, other, path);
    });
  }
  sameAtom(left, right, path) {
    if (--this.remaining < 0 || path.length > limits.depth) {
      throw issue("limit", "CUE export work limit exceeded", path, left.sources);
    }
    if (left === right) {
      return true;
    }
    if (left.kind === "scalar" && right.kind === "scalar") {
      if ("literal" in left || "literal" in right) {
        return left.type === right.type && left.literal === right.literal;
      }
      return left.type === right.type && sameLimit(left.lower, right.lower) && sameLimit(left.upper, right.upper) && left.regex?.length === right.regex?.length && (left.regex?.every((regex, index) => regex.expression.source === right.regex?.[index]?.expression.source) ?? true);
    }
    if (left.kind === "struct" && right.kind === "struct") {
      if (left.closed !== right.closed || left.fields.size !== right.fields.size) {
        return false;
      }
      for (const [key, field] of left.fields) {
        const other = right.fields.get(key);
        if (other?.presence !== field.presence || field.references?.length !== other.references?.length || !(field.references?.every((ref, index) => ref.name === other.references?.[index]?.name) ?? true) || !this.sameChoice(field.value, other.value, [...path, key])) {
          return false;
        }
      }
      return true;
    }
    if (left.kind === "list" && right.kind === "list") {
      return left.rest === undefined === (right.rest === undefined) && left.prefix.length === right.prefix.length && left.prefix.every((item, index) => this.sameChoice(item, present(right.prefix[index]), [...path, index]));
    }
    return false;
  }
  fromAtom(atom, path) {
    switch (atom.kind) {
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
      case "list":
        return atom.prefix.map((item, index) => this.fromChoice(item, [...path, index]));
      case "struct": {
        const entries = [];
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
        const object = Object.fromEntries(entries);
        Object.setPrototypeOf(object, null);
        return object;
      }
    }
  }
}
function evaluate(value, deferred = false) {
  try {
    return { ok: true, value: new Exporter().fromChoice(deferred ? resolveDeferred(value) : value, []) };
  } catch (error) {
    if (error instanceof CueError) {
      return { ok: false, error: error.diagnostic };
    }
    throw error;
  }
}
function exportJson(value, deferred = false) {
  return encode(new Exporter().fromChoice(deferred ? resolveDeferred(value) : value, []));
}

// src/complete.ts
const inputSpan = Object.freeze({ file: "<data>", start: 0, end: 0, line: 1, column: 1 });

class DataReader {
  sources = [inputSpan];
  active = new Set;
  remaining = limits.work;
  text = limits.source;
  read(input, path) {
    if (--this.remaining < 0 || path.length > limits.depth) {
      throw issue("limit", "External data work or nesting limit exceeded", path, this.sources);
    }
    if (input === null) {
      return this.literal(input, "null");
    }
    if (typeof input === "boolean") {
      return this.literal(input, "bool");
    }
    if (typeof input === "string") {
      this.readText(input, path);
      return this.literal(input, "string");
    }
    if (isNumber(input)) {
      return this.literal(input === 0 ? 0 : input, Number.isInteger(input) ? "int" : "float");
    }
    if (typeof input !== "object") {
      throw issue("type", "Expected a JSON-compatible value with safe numeric precision", path, this.sources);
    }
    if (this.active.has(input)) {
      throw issue("cycle", "External data contains a cycle", path, this.sources);
    }
    this.active.add(input);
    const value = Array.isArray(input) ? this.list(input, path) : this.struct(input, path);
    this.active.delete(input);
    return value;
  }
  literal(literal, type) {
    return choice({ kind: "scalar", type, literal, sources: this.sources });
  }
  readText(text, path) {
    this.text -= text.length;
    if (text.length > limits.string || this.text < 0) {
      throw issue("limit", "External data text limit exceeded", path, this.sources);
    }
    if (!wellFormed(text)) {
      throw issue("type", "External data contains ill-formed Unicode", path, this.sources);
    }
  }
  property(input, key, path) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) {
      throw issue("type", "External data must use dense arrays and own data properties", path, this.sources);
    }
    const value = descriptor.value;
    return this.read(value, path);
  }
  list(input, path) {
    if (input.length > this.remaining) {
      throw issue("limit", "External data work limit exceeded", path, this.sources);
    }
    const prefix = [];
    for (let index = 0;index < input.length; index++) {
      prefix.push(this.property(input, index, [...path, index]));
    }
    return choice({ kind: "list", prefix, rest: undefined, sources: this.sources });
  }
  struct(input, path) {
    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) {
      throw issue("type", "Expected a plain external data object", path, this.sources);
    }
    const fields = new Map;
    for (const key in input) {
      if (!Object.hasOwn(input, key)) {
        continue;
      }
      const at = [...path, key];
      this.readText(key, at);
      fields.set(key, { presence: "regular", value: this.property(input, key, at) });
    }
    return choice({ kind: "struct", fields, pattern: undefined, closed: false, sources: this.sources });
  }
}
function complete(schema, input, deferred = false) {
  try {
    const data = new DataReader().read(input, []);
    return evaluate(meet(schema, data, new Budget), deferred);
  } catch (error) {
    if (error instanceof CueError) {
      return { ok: false, error: error.diagnostic };
    }
    throw error;
  }
}

// src/compiler.ts
function record(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
}
function spend(fuel, depth) {
  return --fuel.remaining >= 0 && depth <= limits.depth;
}
function spendText(input, fuel) {
  fuel.text -= input.length;
  return input.length <= limits.string && fuel.text >= 0;
}
function string(input, fuel) {
  return spendText(input, fuel) && wellFormed(input);
}
function matchScalar(atom) {
  if (atom.type === "any") {
    return json;
  }
  if (atom.type === "string") {
    const { literal, regex } = atom;
    if (typeof literal === "string") {
      return (input, fuel) => typeof input === "string" && spendText(input, fuel) && input === literal;
    }
    const first = regex?.[0];
    if (regex?.length === 1 && first) {
      const checkText = first.asciiOnly ? spendText : string;
      const expression = first.expression;
      return (input, fuel) => typeof input === "string" && checkText(input, fuel) && expression.test(input);
    }
    if (!regex) {
      return (input, fuel) => typeof input === "string" && string(input, fuel);
    }
    const checkText = regex.some((constraint) => constraint.asciiOnly) ? spendText : string;
    return (input, fuel) => typeof input === "string" && checkText(input, fuel) && acceptsScalar(input, atom);
  }
  return (input) => acceptsScalar(input, atom);
}
function json(input, fuel, depth) {
  if (!spend(fuel, depth)) {
    return false;
  }
  if (input === null || typeof input === "boolean" || isNumber(input)) {
    return true;
  }
  if (typeof input === "string") {
    return string(input, fuel);
  }
  if (Array.isArray(input)) {
    for (let i = 0;i < input.length; i++) {
      if (!Object.hasOwn(input, i) || !json(input[i], fuel, depth + 1)) {
        return false;
      }
    }
    return true;
  }
  if (!record(input)) {
    return false;
  }
  for (const key in input) {
    if (Object.hasOwn(input, key) && (!string(key, fuel) || !json(input[key], fuel, depth + 1))) {
      return false;
    }
  }
  return true;
}
function dispatchKey(values) {
  const first = values[0];
  if (first?.kind !== "struct") {
    return;
  }
  for (const [key, field] of first.fields) {
    if (field.presence === "optional") {
      continue;
    }
    const seen = new Set;
    for (const value of values) {
      const candidate = value.kind === "struct" ? value.fields.get(key) : undefined;
      const options = candidate?.value.branches;
      const atom = options?.[0];
      if (candidate?.presence === "optional" || options?.length !== 1 || atom?.kind !== "scalar" || typeof atom.literal !== "string" || seen.has(atom.literal)) {
        break;
      }
      seen.add(atom.literal);
    }
    if (seen.size === values.length) {
      return key;
    }
  }
  return;
}

class Compiler {
  cache = new Map;
  remaining = limits.work;
  choice(value, depth) {
    if (--this.remaining < 0 || depth > limits.depth) {
      fail("limit", "CUE compiler work limit exceeded", present(value.sources[0]));
    }
    const cached = this.cache.get(value);
    if (cached) {
      return cached;
    }
    const result = this.alternatives(value, depth);
    this.cache.set(value, result);
    return result;
  }
  alternatives(value, depth) {
    const first = value.branches[0];
    if (!first) {
      return {
        check: () => false,
        explain: (_input, _fuel, path) => ({
          code: "conflict",
          message: "Incompatible CUE constraints",
          path,
          sources: value.sources
        })
      };
    }
    if (value.branches.length === 1) {
      return this.atom(first, depth);
    }
    const alternatives = value.branches.map((atom) => this.atom(atom, depth));
    const key = dispatchKey(value.branches);
    if (key !== undefined) {
      const dispatch = new Map;
      for (const [i, atom] of value.branches.entries()) {
        const tag = atom.kind === "struct" ? atom.fields.get(key)?.value.branches[0] : undefined;
        if (tag?.kind !== "scalar" || typeof tag.literal !== "string") {
          throw Error("Invalid CUE disjunction tag");
        }
        dispatch.set(tag.literal, present(alternatives[i]));
      }
      const select = (input) => record(input) && Object.hasOwn(input, key) ? dispatch.get(input[key]) : undefined;
      return {
        check: (input, fuel, level) => select(input)?.check(input, fuel, level) ?? false,
        explain: (input, fuel, path) => {
          const branch = select(input);
          if (branch) {
            return branch.explain(input, fuel, path);
          }
          return {
            code: "type",
            message: "Missing or unknown disjunction tag",
            path: [...path, key],
            sources: value.sources
          };
        }
      };
    }
    return {
      check: (input, fuel, level) => {
        if (!spend(fuel, level)) {
          return false;
        }
        const outer = fuel.tryingAlternatives;
        fuel.tryingAlternatives = true;
        try {
          return alternatives.some((member) => member.check(input, fuel, level));
        } finally {
          fuel.tryingAlternatives = outer;
        }
      },
      explain: (input, fuel, path) => {
        if (!spend(fuel, path.length)) {
          return { code: "limit", message: "Validation work limit exceeded", path, sources: value.sources };
        }
        let best;
        for (const member of alternatives) {
          const error = member.explain(input, fuel, path);
          if (!error || error.code === "limit") {
            return error;
          }
          if (!best || error.path.length > best.path.length) {
            best = error;
          }
        }
        return best;
      }
    };
  }
  atom(atom, depth) {
    const failure = (path, code = "type", message = "Value does not satisfy the CUE constraint") => ({ code, message, path, sources: atom.sources });
    switch (atom.kind) {
      case "scalar": {
        const matches = matchScalar(atom);
        return {
          check: (input, fuel, level) => spend(fuel, level) && matches(input, fuel, level),
          explain: (input, fuel, path) => {
            if (!spend(fuel, path.length)) {
              return failure(path, "limit", "Validation work limit exceeded");
            }
            return matches(input, fuel, path.length) ? undefined : failure(path);
          }
        };
      }
      case "list": {
        const prefix = atom.prefix.map((item) => this.choice(item, depth + 1));
        const rest = atom.rest && this.choice(atom.rest, depth + 1);
        const list = (input) => Array.isArray(input) && input.length >= prefix.length && (rest !== undefined || input.length === prefix.length);
        return {
          check: (input, fuel, level) => {
            if (!spend(fuel, level) || !list(input)) {
              return false;
            }
            for (let i = 0;i < input.length; i++) {
              const child = prefix[i] ?? rest;
              if (!child || !Object.hasOwn(input, i) || !child.check(input[i], fuel, level + 1)) {
                return false;
              }
            }
            return true;
          },
          explain: (input, fuel, path) => {
            if (!spend(fuel, path.length)) {
              return failure(path, "limit", "Validation work limit exceeded");
            }
            if (!list(input)) {
              return failure(path, "type", "Expected a list with the declared length");
            }
            for (let i = 0;i < input.length; i++) {
              const at = [...path, i];
              if (!Object.hasOwn(input, i)) {
                return failure(at, "required", "Sparse lists are unsupported");
              }
              const error = (prefix[i] ?? rest)?.explain(input[i], fuel, at);
              if (error) {
                return error;
              }
            }
            return;
          }
        };
      }
      case "struct": {
        const fields = new Map([...atom.fields].map(([key, field]) => [
          key,
          { ...this.choice(field.value, depth + 1), required: field.presence !== "optional" }
        ]));
        const required = [...fields].filter(([, field]) => field.required).map(([key]) => key);
        const pattern = atom.pattern && this.choice(atom.pattern, depth + 1);
        return {
          check: (input, fuel, level) => {
            if (!spend(fuel, level) || !record(input)) {
              return false;
            }
            if (fuel.tryingAlternatives) {
              for (const key of required) {
                if (!Object.prototype.propertyIsEnumerable.call(input, key)) {
                  return false;
                }
              }
            }
            let missing = required.length;
            for (const key in input) {
              if (!Object.hasOwn(input, key)) {
                continue;
              }
              const named = fields.get(key);
              if (named?.required === true) {
                missing--;
              }
              const field = named ?? pattern;
              if (!named && !string(key, fuel)) {
                return false;
              }
              if (field ? !field.check(input[key], fuel, level + 1) : atom.closed || !json(input[key], fuel, level + 1)) {
                return false;
              }
            }
            return missing === 0;
          },
          explain: (input, fuel, path) => {
            if (!spend(fuel, path.length)) {
              return failure(path, "limit", "Validation work limit exceeded");
            }
            if (!record(input)) {
              return failure(path, "type", "Expected a JSON object");
            }
            for (const key of required) {
              if (!Object.prototype.propertyIsEnumerable.call(input, key)) {
                return {
                  code: "required",
                  message: "Missing required field",
                  path: [...path, key],
                  sources: present(atom.fields.get(key)).value.sources
                };
              }
            }
            for (const key of Object.keys(input)) {
              const at = [...path, key];
              const named = fields.get(key);
              const field = named ?? pattern;
              if (!named && !string(key, fuel)) {
                return failure(at, "field", "Unsupported field name");
              }
              if (field) {
                const error = field.explain(input[key], fuel, at);
                if (error) {
                  return error;
                }
              } else if (atom.closed) {
                return failure(at, "field", "Field is outside the closed struct");
              } else if (!json(input[key], fuel, at.length)) {
                return failure(at, "type", "Expected a bounded JSON value");
              }
            }
            return;
          }
        };
      }
    }
  }
}
function compile(value) {
  const compiled = new Compiler().choice(value, 0);
  const budget = () => ({ remaining: limits.work, text: limits.source * 8, tryingAlternatives: false });
  const check = (input) => {
    const fuel = budget();
    return compiled.check(input, fuel, 0) && fuel.text >= 0;
  };
  return {
    check,
    validate(input) {
      if (check(input)) {
        return { ok: true };
      }
      return {
        ok: false,
        error: compiled.explain(input, budget(), []) ?? {
          code: "limit",
          message: "Validation work limit exceeded",
          path: [],
          sources: value.sources
        }
      };
    }
  };
}

// src/numeric.ts
const integerLiteral = /^-?(?:0|[1-9](?:_?\d)*)$/;
const radixPrefix = /^-?0[xXbo]/;
const radixLiteral = /^-?0(?:[xX]_?[0-9a-fA-F](?:_?[0-9a-fA-F])*|b_?[01](?:_?[01])*|o_?[0-7](?:_?[0-7])*)$/;
const suffixLiteral = /([KMGTP])(i?)$/;
const decimalLiteral = /^-?(?:(?!0_)\d(?:_?\d)*(?:\.(?:_?\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?_?\d(?:_?\d)*)?$/;
function decimalKey(text) {
  const parts = text.toLowerCase().split("e");
  const mantissa = present(parts[0]);
  const point = mantissa.indexOf(".");
  const coefficient = mantissa.replace(".", "").replace(/^-?0*/, "");
  const digits = coefficient.replace(/0+$/, "");
  const scale = (point < 0 ? 0 : mantissa.length - point - 1) - Number(parts[1] ?? 0) + digits.length - coefficient.length;
  return digits.length === 0 ? "0" : (text.startsWith("-") ? "-" : "") + digits + ":" + String(scale);
}
function integer(value, span) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    fail("unsupported", "Numeric literal exceeds the supported JavaScript range", span);
  }
  return { value: number, decimal: false };
}
function parseNumeric(text, span) {
  if (text.length > 512) {
    fail("limit", "CUE numeric literal exceeds 512 source characters", span);
  }
  if (radixPrefix.test(text)) {
    if (!radixLiteral.test(text)) {
      fail("syntax", "Invalid CUE base-prefixed integer", span);
    }
    const negative = text.startsWith("-");
    const magnitude = BigInt(text.slice(negative ? 1 : 0).replaceAll("_", ""));
    return integer(negative ? -magnitude : magnitude, span);
  }
  const suffix = suffixLiteral.exec(text);
  if (suffix) {
    const mantissa = text.slice(0, suffix.index);
    if (!(mantissa.includes(".") ? decimalLiteral : integerLiteral).test(mantissa)) {
      fail("syntax", "Invalid CUE multiplier mantissa", span);
    }
    const digits = mantissa.replaceAll("_", "");
    const point = digits.indexOf(".");
    const scale = point < 0 ? 0 : digits.length - point - 1;
    const denominator = 10n ** BigInt(scale);
    const multiplierBase = suffix[2] === "i" ? 1024n : 1000n;
    const multiplierPower = "KMGTP".indexOf(present(suffix[1])) + 1;
    const scaled = BigInt(digits.replace(".", "")) * multiplierBase ** BigInt(multiplierPower);
    if (scaled % denominator !== 0n) {
      fail("unsupported", "CUE multiplier must produce an exact integer", span);
    }
    return integer(scaled / denominator, span);
  }
  const decimal = /[.eE]/.test(text);
  if (!(decimal ? decimalLiteral : integerLiteral).test(text)) {
    fail("unsupported", "Expected a base-10 numeric literal", span);
  }
  const spelling = text.replaceAll("_", "");
  if (decimal) {
    const exponent = Number(spelling.split(/[eE]/)[1] ?? 0);
    if (exponent < -2147483648 || exponent > 2147483647) {
      fail("unsupported", "CUE exponent exceeds the supported range", span);
    }
  }
  const value = Number(spelling);
  if (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) {
    fail("unsupported", "Numeric literal exceeds the supported JavaScript range", span);
  }
  if (decimal && decimalKey(spelling) !== decimalKey(String(value))) {
    fail("unsupported", "CUE decimal cannot round-trip through a JavaScript number", span);
  }
  return { value: value === 0 ? 0 : value, decimal };
}

// src/string.ts
const escapes = new Map([
  ["a", "\x07"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", `
`],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["/", "/"],
  ["\\", "\\"],
  ['"', '"']
]);
function readEscape(source, index, span) {
  const escaped = source[index];
  const simple = escaped === undefined ? undefined : escapes.get(escaped);
  if (simple !== undefined) {
    return { end: index + 1, value: simple };
  }
  if (escaped === "u" || escaped === "U") {
    const end = index + (escaped === "u" ? 5 : 9);
    const hex = source.slice(index + 1, end);
    const point = Number.parseInt(hex, 16);
    if (end > source.length || !/^[0-9a-fA-F]+$/.test(hex) || point > 1114111) {
      fail("syntax", "Invalid CUE Unicode escape", span);
    }
    return { end, value: String.fromCodePoint(point) };
  }
  if (escaped === "(") {
    fail("unsupported", "CUE string interpolation is unsupported", span);
  }
  if (escaped === "\r" || escaped === `
`) {
    fail("unsupported", "CUE string line continuations are unsupported", span);
  }
  return fail("syntax", "Invalid CUE string escape", span);
}
function unescape(body, marker, stripCR, span) {
  const literal = (text) => stripCR ? text.replaceAll("\r", "") : text;
  const first = body.indexOf(marker);
  if (first < 0) {
    return literal(body);
  }
  const parts = [literal(body.slice(0, first))];
  let start = first;
  while (start >= 0) {
    const { end, value } = readEscape(body, start + marker.length, span);
    parts.push(value);
    start = body.indexOf(marker, end);
    const code = value.charCodeAt(0);
    if (code >= 55296 && code <= 56319 && value.length === 1 && start !== end) {
      fail("syntax", "Unpaired surrogate in CUE string", span);
    }
    parts.push(literal(body.slice(end, start < 0 ? body.length : start)));
  }
  const value = parts.join("");
  if (!wellFormed(value)) {
    fail("syntax", "Unpaired surrogate in CUE string", span);
  }
  return value;
}
function multilineBody(source, start, lineStart, end, span) {
  const indent = source.slice(lineStart, end);
  const lines = source.slice(start, Math.max(start, lineStart - 1)).split(`
`);
  if (lineStart === start) {
    return "";
  }
  for (let index = 0;index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (line === "") {
      continue;
    }
    if (!line.startsWith(indent)) {
      fail("syntax", "Multiline CUE string indentation must match its closing delimiter", span);
    }
    lines[index] = line.slice(indent.length).replaceAll("\r", "");
  }
  return lines.join(`
`);
}
function scanString(source, span) {
  let quote = span.start;
  while (source[quote] === "#") {
    quote++;
  }
  if (source[quote] !== '"') {
    return;
  }
  const hashes = source.slice(span.start, quote);
  const marker = "\\" + hashes;
  const triple = source.startsWith('"""', quote);
  const singleQuoteContent = hashes !== "" && source.startsWith(hashes, quote + 3);
  const multiline = triple && !singleQuoteContent;
  const delimiter = (multiline ? '"""' : '"') + hashes;
  let start = quote + 1;
  if (multiline) {
    const newline = source.startsWith(`\r
`, quote + 3) ? quote + 4 : quote + 3;
    if (source[newline] !== `
`) {
      fail("syntax", "Multiline CUE string opening delimiter must end with a newline", { ...span, end: quote + 3 });
    }
    start = newline + 1;
  }
  let lineStart = start;
  let indentation = true;
  for (let offset = start;offset < source.length; offset++) {
    const char = source[offset];
    if ((!multiline || indentation) && char === '"' && source.startsWith(delimiter, offset)) {
      const end = offset + delimiter.length;
      const location = { ...span, end };
      const body = multiline ? multilineBody(source, start, lineStart, offset, location) : source.slice(start, offset);
      if (!wellFormed(body) || body.includes("\x00") || body.includes("\uFEFF")) {
        fail("syntax", "Invalid Unicode character in CUE string", location);
      }
      return { end, value: unescape(body, marker, hashes !== "" || body.includes("\\"), location) };
    }
    if (char === `
`) {
      if (!multiline) {
        break;
      }
      lineStart = offset + 1;
      indentation = true;
      continue;
    }
    if (char !== " " && char !== "\t" && char !== "\r") {
      indentation = false;
    }
    if (char === "\\" && source.startsWith(marker, offset)) {
      const index = offset + marker.length;
      offset = readEscape(source, index, { ...span, end: Math.min(index + 1, source.length) }).end - 1;
    }
  }
  return fail("syntax", "Unterminated CUE string", { ...span, end: start });
}

// src/parser.ts
const identifier = /^[A-Za-z][A-Za-z_0-9]*$/;
const definition = /^#[A-Za-z_][A-Za-z_0-9]*$/;
const lexeme = /[ \t\r\n]+|\/\/[^\r\n]*|#[A-Za-z_][A-Za-z_0-9]*|[A-Za-z_][A-Za-z_0-9]*|-?(?:0(?:[xX][0-9a-fA-F_]*|[bo][\d_]*)|(?:\d[\d_]*(?:\.(?!\.)[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+|[KMGTP]i?)?)|\.\.\.|=~|!~|!=|>=|<=|<-|[{}[\]():,!?&|<>*.]/gy;
function tokenize(source, file) {
  const tokens = [];
  let offset = 0;
  let line = 1;
  let column = 1;
  if (source.length > limits.source) {
    fail("limit", "CUE source is too large", { file, start: 0, end: 0, line, column });
  }
  while (offset < source.length) {
    const start = { file, start: offset, end: offset + 1, line, column };
    const literal = source[offset] === '"' || source[offset] === "#" ? scanString(source, start) : undefined;
    lexeme.lastIndex = offset;
    const match = literal ? undefined : lexeme.exec(source);
    if (!literal && !match) {
      fail("unsupported", `Unsupported CUE token ${JSON.stringify(source[offset])}`, start);
    }
    const end = literal?.end ?? lexeme.lastIndex;
    const span = { ...start, end };
    const text = literal ? source.slice(offset, end) : present(match?.[0]);
    for (const char of text) {
      if (char === `
`) {
        line++;
        column = 1;
      } else {
        column += char.length;
      }
    }
    if (!/^[ \t\r\n/]/.test(text)) {
      tokens.push({ text, span, endLine: line, ...literal ? { value: literal.value } : {} });
    }
    if (tokens.length > limits.tokens) {
      fail("limit", "Too many CUE tokens", span);
    }
    offset = end;
  }
  tokens.push({ text: "", endLine: line, span: { file, start: offset, end: offset, line, column } });
  return tokens;
}

class Parser {
  tokens;
  index = 0;
  depth = 0;
  constructor(tokens) {
    this.tokens = tokens;
  }
  peek(ahead = 0) {
    return this.tokens[this.index + ahead] ?? present(this.tokens.at(-1));
  }
  take() {
    const token = this.peek();
    if (token.text === "") {
      fail("syntax", "Unexpected end of CUE source", token.span);
    }
    this.index++;
    return token;
  }
  accept(text) {
    if (this.peek().text !== text) {
      return false;
    }
    this.index++;
    return true;
  }
  expect(text) {
    const token = this.take();
    if (token.text !== text) {
      fail("syntax", `Expected ${text}, got ${token.text}`, token.span);
    }
    return token;
  }
  sameLine(text) {
    const token = this.peek();
    if (token.span.line !== this.tokens[this.index - 1]?.endLine) {
      fail("syntax", `Unexpected newline before ${text}`, token.span);
    }
  }
  span(start) {
    return { ...start, end: this.tokens[this.index - 1]?.span.end ?? start.end };
  }
  string(token) {
    return token.value ?? fail("syntax", "Expected a quoted string", token.span);
  }
  file() {
    const start = this.peek().span;
    let packageName;
    if (this.accept("package")) {
      const name = this.take();
      if (!identifier.test(name.text)) {
        fail("syntax", "Expected package name", name.span);
      }
      packageName = name.text;
      this.separator("");
    }
    const declarations = this.declarations("");
    return { span: this.span(start), packageName, declarations };
  }
  separator(end) {
    if (this.accept(",") || this.peek().text === end) {
      return;
    }
    const previous = this.tokens[this.index - 1];
    if (previous && previous.endLine < this.peek().span.line) {
      return;
    }
    fail("syntax", "Expected a comma or newline", this.peek().span);
  }
  declarations(end) {
    const declarations = [];
    while (this.peek().text !== end) {
      declarations.push(this.declaration());
      this.separator(end);
    }
    if (end !== "") {
      this.expect(end);
    }
    return declarations;
  }
  declaration() {
    const token = this.take();
    const { text, span } = token;
    if (text === "[") {
      this.expect("string");
      this.expect("]");
      this.sameLine(":");
      this.expect(":");
      const value = this.expression();
      return { kind: "pattern", value, span: this.span(span) };
    }
    if (definition.test(text)) {
      if (this.peek().text === ":") {
        this.sameLine(":");
        this.expect(":");
        const value = this.expression();
        return { kind: "definition", name: text, value, span: this.span(span) };
      }
      return { kind: "embedding", name: text, value: { kind: "reference", name: text, span }, span };
    }
    const quoted = token.value !== undefined;
    if (!quoted && (!identifier.test(text) || ["import", "let", "for", "if", "package", "true", "false", "null"].includes(text))) {
      fail("unsupported", `Unsupported declaration ${text}`, span);
    }
    if (!quoted && ["int", "float", "number", "string", "bool"].includes(text)) {
      fail("unsupported", "Shadowing a predeclared CUE type is unsupported", span);
    }
    const name = quoted ? this.string(token) : text;
    this.sameLine("field marker or colon");
    let presence = "regular";
    if (this.accept("!")) {
      presence = "required";
    } else if (this.accept("?")) {
      presence = "optional";
    }
    this.expect(":");
    const value = this.expression();
    return { kind: "field", name, presence, quoted, value, span: this.span(span) };
  }
  expression() {
    if (++this.depth > limits.depth) {
      fail("limit", "CUE syntax nesting limit exceeded", this.peek().span);
    }
    const expression = this.sequence("or", "|", () => this.sequence("and", "&", () => this.primary()));
    this.depth--;
    return expression;
  }
  sequence(kind, operator, read) {
    const first = read();
    const values = [first];
    while (this.peek().span.line === this.tokens[this.index - 1]?.endLine && this.accept(operator)) {
      values.push(read());
    }
    return values.length === 1 ? first : { kind, values, span: this.span(first.span) };
  }
  reference(name, span) {
    const selectors = [];
    while (this.peek().span.line === this.tokens[this.index - 1]?.endLine && this.accept(".")) {
      const label = this.take();
      if (!identifier.test(label.text) && (label.value === undefined || !label.text.startsWith('"') || label.text.startsWith('"""'))) {
        fail("unsupported", "A CUE field selector must use a static label", label.span);
      }
      if (selectors.length >= limits.depth) {
        fail("limit", "CUE selector depth limit exceeded", label.span);
      }
      selectors.push({ name: label.value ?? label.text, span: label.span });
    }
    return selectors.length > 0 ? { kind: "reference", name, selectors, span: this.span(span) } : { kind: "reference", name, span };
  }
  primary() {
    const token = this.take();
    const { text, span } = token;
    switch (text) {
      case "{": {
        const declarations = this.declarations("}");
        return { kind: "struct", declarations, span: this.span(span) };
      }
      case "[": {
        const prefix = [];
        let rest;
        while (this.peek().text !== "]") {
          if (this.accept("...")) {
            rest = this.expression();
            this.accept(",");
            break;
          }
          prefix.push(this.expression());
          this.separator("]");
        }
        this.expect("]");
        return { kind: "list", prefix, rest, span: this.span(span) };
      }
      case "(": {
        const value = this.expression();
        this.sameLine(")");
        this.expect(")");
        return { ...value, span: this.span(span) };
      }
      case "close": {
        if (this.peek().span.line !== span.line || !this.accept("(")) {
          return this.reference(text, span);
        }
        const value = this.expression();
        this.accept(",");
        this.expect(")");
        return { kind: "close", value, span: this.span(span) };
      }
      case "*": {
        if (this.peek().text === "*") {
          fail("unsupported", "Repeated default marker", this.peek().span);
        }
        const value = this.primary();
        return { kind: "default", value, span: this.span(span) };
      }
      case "int":
      case "float":
      case "number":
      case "string":
      case "bool":
      case "_":
        return { kind: "primitive", type: text, span };
      case "null":
        return { kind: "literal", value: null, span };
      case "true":
      case "false":
        return { kind: "literal", value: text === "true", span };
      case "=~": {
        const pattern = this.string(this.take());
        return { kind: "regex", pattern, span: this.span(span) };
      }
      case "<":
      case "<=":
      case ">":
      case ">=": {
        const number = this.take();
        const { value } = parseNumeric(number.text, number.span);
        return { kind: "bound", op: text, value, span: this.span(span) };
      }
      default:
        if (identifier.test(text) || definition.test(text)) {
          return this.reference(text, span);
        }
        if (token.value !== undefined) {
          return { kind: "literal", value: token.value, span };
        }
        if (/^-?(?:\d|\.\d)/.test(text)) {
          const { value, decimal } = parseNumeric(text, span);
          return { kind: "literal", value, span, ...decimal ? { decimal: true } : {} };
        }
        fail("unsupported", `Unsupported CUE expression ${text}`, span);
    }
  }
}
function parse(source, file = "<input>") {
  return new Parser(tokenize(source, file)).file();
}

// src/types.ts
const reservedTypeNames = new Set([
  "any",
  "as",
  "await",
  "bigint",
  "boolean",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "never",
  "new",
  "null",
  "number",
  "object",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "string",
  "super",
  "switch",
  "symbol",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "undefined",
  "unknown",
  "var",
  "void",
  "while",
  "with",
  "yield"
]);
const inheritedObjectKeys = new Set([
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf"
]);
function compare(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}
function generate(selections, options) {
  const runtimeOnly = new Set;
  let remaining = limits.work;
  let outputLength = 0;
  function consume(choice, depth) {
    if (--remaining < 0 || depth > limits.depth || outputLength > limits.source) {
      fail("limit", "Type generation work limit exceeded", present(choice.sources[0]));
    }
  }
  function unionFields(choice, depth) {
    if (options?.normalizeUnions !== true || choice.branches.length < 2) {
      return;
    }
    const names = new Set;
    for (const atom of choice.branches) {
      if (atom.kind !== "struct" || !atom.closed || atom.pattern) {
        return;
      }
      for (const key of atom.fields.keys()) {
        consume(choice, depth);
        names.add(key);
      }
    }
    return names;
  }
  function render(choice, depth) {
    consume(choice, depth);
    const names = unionFields(choice, depth);
    if (choice.defaults) {
      runtimeOnly.add("default selection");
    }
    const types = choice.branches.map((atom) => {
      switch (atom.kind) {
        case "scalar":
          if (atom.type === "float") {
            runtimeOnly.add("CUE float kind");
          }
          if ("literal" in atom) {
            return JSON.stringify(atom.literal);
          }
          if (atom.regex) {
            runtimeOnly.add("regular expressions");
          }
          if (atom.lower || atom.upper) {
            runtimeOnly.add("numeric bounds");
          }
          if (atom.type === "int") {
            runtimeOnly.add("integer and safe range");
          }
          if (atom.type === "int" || atom.type === "float" || atom.type === "number") {
            return "number";
          }
          if (atom.type === "any") {
            return "unknown";
          }
          if (atom.type === "bool") {
            return "boolean";
          }
          return atom.type;
        case "struct": {
          if (atom.closed) {
            runtimeOnly.add("exact object keys");
          }
          const fields = [...names ?? atom.fields.keys()].sort(compare);
          const parts = [];
          for (const key of fields) {
            const field = atom.fields.get(key);
            if (!field) {
              if (inheritedObjectKeys.has(key)) {
                continue;
              }
              const forbidden = `${JSON.stringify(key)}?: never`;
              outputLength += forbidden.length;
              consume(choice, depth);
              parts.push(forbidden);
              continue;
            }
            const type = render(field.value, depth + 1);
            parts.push(`${JSON.stringify(key)}${field.presence === "optional" ? "?" : ""}: ${type}`);
          }
          if (atom.pattern) {
            const index = `{ [key: string]: ${render(atom.pattern, depth + 1)} }`;
            return parts.length > 0 ? `{ ${parts.join("; ")} } & ${index}` : index;
          }
          if (!atom.closed) {
            parts.push("[key: string]: unknown");
          }
          return parts.length > 0 ? `{ ${parts.join("; ")} }` : "{ [key: string]: never }";
        }
        case "list": {
          const prefix = atom.prefix.map((item) => render(item, depth + 1));
          if (atom.rest) {
            prefix.push(`...(${render(atom.rest, depth + 1)})[]`);
          }
          return `[${prefix.join(", ")}]`;
        }
      }
    });
    const type = types.length > 0 ? [...new Set(types)].sort().join(" | ") : "never";
    outputLength += type.length;
    return type;
  }
  const aliases = selections.map((selection) => ({
    ...selection,
    name: reservedTypeNames.has(selection.name) ? `$${selection.name}` : selection.name
  }));
  const names = new Set;
  for (const { name, span } of aliases) {
    if (names.has(name)) {
      fail("unsupported", `Duplicate generated type ${name}`, span);
    }
    names.add(name);
  }
  const declarations = [];
  for (const { name, span, prepare } of aliases.sort((a, b) => compare(a.name, b.name))) {
    const prefix = `export type ${name} = `;
    outputLength += prefix.length + 2;
    if (outputLength > limits.source) {
      fail("limit", "Type generation output limit exceeded", span);
    }
    const type = render(prepare(), 0);
    if (outputLength > limits.source) {
      fail("limit", "Type generation output limit exceeded", span);
    }
    declarations.push(`${prefix}${type};
`);
  }
  return { declaration: declarations.join(""), runtimeOnly: [...runtimeOnly].sort() };
}

// src/schema.ts
const jsonValue = { $ref: "#/$defs/JsonValue" };
const numberRange = { minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER };
const unicode = { not: { pattern: "[\\uD800-\\uDFFF]" } };
const stringSchema = { type: "string", ...unicode };
function generateSchema(value) {
  let remaining = limits.work;
  let size = 0;
  function spend(amount, depth) {
    remaining--;
    size += amount;
    if (remaining < 0 || depth > limits.depth || size > limits.source) {
      fail("limit", "JSON Schema generation limit exceeded", present(value.sources[0]));
    }
  }
  function choice(input, depth) {
    spend(24, depth);
    if (input.branches.length === 0)
      return false;
    const branches = input.branches.map((branch) => atom(branch, depth));
    if (branches.length === 1)
      return present(branches[0]);
    return { anyOf: branches };
  }
  function atom(input, depth) {
    spend(64, depth);
    switch (input.kind) {
      case "scalar": {
        if (input.type === "any")
          return jsonValue;
        let type = input.type;
        if (input.type === "bool")
          type = "boolean";
        if (input.type === "int")
          type = "integer";
        if (input.type === "float")
          type = "number";
        const result = { type };
        if (type === "number" || type === "integer") {
          Object.assign(result, numberRange);
          if (input.type === "float")
            result["not"] = { type: "integer" };
          if (input.lower) {
            if (input.lower.value >= numberRange.minimum) {
              result[input.lower.inclusive ? "minimum" : "exclusiveMinimum"] = input.lower.value;
            }
          }
          if (input.upper) {
            if (input.upper.value <= numberRange.maximum) {
              result[input.upper.inclusive ? "maximum" : "exclusiveMaximum"] = input.upper.value;
            }
          }
        }
        if (type === "string")
          Object.assign(result, unicode);
        if ("literal" in input) {
          spend(JSON.stringify(input.literal).length, depth);
          result["const"] = input.literal;
        }
        if (input.regex !== undefined && input.regex.length > 0) {
          result["allOf"] = input.regex.map((regex) => {
            spend(regex.expression.source.length, depth);
            return { pattern: regex.expression.source };
          });
        }
        return result;
      }
      case "struct": {
        const fields = [...input.fields].sort(([a], [b]) => {
          if (a < b)
            return -1;
          if (a > b)
            return 1;
          return 0;
        });
        const required = [];
        const properties = Object.fromEntries(fields.map(([key, field]) => {
          spend(key.length * 2, depth);
          if (field.presence !== "optional")
            required.push(key);
          return [key, choice(field.value, depth + 1)];
        }));
        let additionalProperties = input.closed ? false : jsonValue;
        if (input.pattern)
          additionalProperties = choice(input.pattern, depth + 1);
        return {
          type: "object",
          propertyNames: stringSchema,
          properties,
          ...required.length > 0 ? { required } : {},
          additionalProperties
        };
      }
      case "list":
        return {
          type: "array",
          minItems: input.prefix.length,
          ...input.prefix.length > 0 ? { prefixItems: input.prefix.map((item) => choice(item, depth + 1)) } : {},
          items: input.rest ? choice(input.rest, depth + 1) : false
        };
    }
  }
  const root = choice(value, 0);
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $defs: {
      JsonValue: {
        anyOf: [
          { type: "null" },
          { type: "boolean" },
          { type: "number", ...numberRange },
          stringSchema,
          { type: "array", items: jsonValue },
          { type: "object", propertyNames: stringSchema, additionalProperties: jsonValue }
        ]
      }
    },
    ...typeof root === "boolean" ? { allOf: [root] } : root
  };
  if (JSON.stringify(schema).length > limits.source) {
    fail("limit", "JSON Schema generation output limit exceeded", present(value.sources[0]));
  }
  return schema;
}

// src/index.ts
function load(source) {
  const inputs = typeof source === "string" ? [{ file: "<input>", text: source }] : source;
  if (inputs.length > limits.files || inputs.reduce((size, input) => size + input.text.length, 0) > limits.source) {
    throw new RangeError("CUE package input exceeds the source limit");
  }
  const files = inputs.map((input) => parse(input.text, input.file));
  const program = analyze(files);
  const select = (name) => {
    if (name === undefined) {
      return program.root;
    }
    const field = program.fields.get(name);
    let value = program.definitions.get(name);
    if (!name.startsWith("#") && field?.presence === "regular") {
      value = field.value;
    }
    if (!value) {
      fail("reference", `Unknown CUE selection ${name}`, present(program.root.sources[0]));
    }
    return value;
  };
  const compileTime = (value) => program.deferred ? resolveDeferred(value, true) : value;
  return {
    evaluate: (name) => evaluate(select(name), program.deferred),
    exportJson: (name) => exportJson(select(name), program.deferred),
    compile: (name) => compile(compileTime(select(name))),
    complete: (name, input) => complete(select(name), input, program.deferred),
    jsonSchema: (name) => generateSchema(compileTime(select(name))),
    types: (nameOrNames, options) => {
      const names = typeof nameOrNames === "string" ? [nameOrNames] : nameOrNames;
      if (names.length === 0 || names.length > limits.alternatives) {
        fail("limit", "Expected a nonempty list of at most 128 type selections", present(program.root.sources[0]));
      }
      const selections = names.map((name) => {
        const value = select(name);
        if (!/^#?[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          fail("unsupported", "Type generation requires an identifier selection", present(value.sources[0]));
        }
        return { name: name.replace(/^#/, ""), span: present(value.sources[0]), prepare: () => compileTime(value) };
      });
      return generate(selections, options);
    }
  };
}
function compileCueValidator(source, definition) {
  return load(source).compile(definition).check;
}
export {
  CueError,
  compileCueValidator,
  load,
  parse
};
