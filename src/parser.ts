import { fail, limits, present } from "./ast.js";
import type {
  ArithmeticOperator,
  ArithmeticTerm,
  Bound,
  ComparisonTerm,
  Comprehension,
  ComprehensionClause,
  CueFile,
  Declaration,
  Expr,
  ImportDeclaration,
  IntegerOperator,
  LabelPattern,
  ListItem,
  Presence,
  Selector,
  Span,
} from "./ast.js";
import { isNumeric, negateNumeric, numericToken, parseNumeric } from "./numeric.js";
import { isHiddenName, normalizeFieldName, streamSafeLabelLimit } from "./field-name.js";
import { CueBytes } from "./bytes.js";
import { scanString } from "./string.js";
import { predeclaredType } from "./predeclared.js";

interface Token {
  readonly text: string;
  readonly span: Span;
  readonly endLine: number;
  readonly value?: string;
  readonly bytes?: CueBytes;
  readonly byteParts?: readonly (CueBytes | readonly Token[])[];
  readonly parts?: readonly (string | readonly Token[])[];
}

const builtinAliases = { __len: "len", __and: "and", __or: "or" } as const;
const identifier = /^[A-Za-z][A-Za-z_0-9]*$/;
const specialBindingNames = new Set([
  "int",
  "float",
  "number",
  "string",
  "bool",
  "null",
  "true",
  "false",
  "div",
  "mod",
  "quo",
  "rem",
  "for",
  "if",
  "in",
  "let",
  "package",
  "import",
]);
const definition = /^_?#[A-Za-z_][A-Za-z_0-9]*$/;
const hiddenField = /^_[A-Za-z0-9][A-Za-z_0-9]*$/;

const lexeme = new RegExp(
  /[ \t\r\n]+|\/\/[^\r\n]*|@version\b|_\|_|_?#[A-Za-z_][A-Za-z_0-9]*|[A-Za-z_][A-Za-z_0-9]*|/.source +
    numericToken.source +
    /|\.\.\.|&&|\|\||==|=~|!~|!=|>=|<=|<-|[{}[\]():,!?&|<>=*+./-]/.source,
  "gy",
);

function isScopedMember(name: string): boolean {
  return definition.test(name) || hiddenField.test(name);
}

function tokenize(source: string, file: string): Token[] {
  let cursor = 0;
  let line = 1;
  let column = 1;
  let count = 0;
  if (source.length > limits.source) {
    fail("limit", "CUE source is too large", { file, start: 0, end: 0, line, column });
  }

  function location(offset: number): Span {
    while (cursor < offset) {
      if (source[cursor++] === "\n") {
        line++;
        column = 1;
      } else {
        column++;
      }
    }

    return { file, start: offset, end: offset, line, column };
  }

  function read(start: number, depth: number, opening?: Span): { end: number; tokens: Token[] } {
    if (depth > limits.depth) {
      fail("limit", "CUE string interpolation nesting limit exceeded", present(opening));
    }

    const tokens: Token[] = [];
    let offset = start;
    let parentheses = 0;
    while (offset < source.length) {
      const point = location(offset);
      const literal =
        source[offset] === '"' || source[offset] === "'" || source[offset] === "#"
          ? scanString(source, point, (marker, expressionStart) => read(expressionStart, depth + 1, location(marker)))
          : undefined;
      lexeme.lastIndex = offset;
      const match = literal ? undefined : lexeme.exec(source);
      if (!literal && !match) {
        fail("unsupported", `Unsupported CUE token ${JSON.stringify(source[offset])}`, { ...point, end: offset + 1 });
      }

      const end = literal?.end ?? lexeme.lastIndex;
      const span = { ...point, end };
      const parts = literal && "parts" in literal ? literal.parts : undefined;
      const text = match?.[0] ?? (parts ? '"' : source.slice(offset, end));
      const endLine = location(end).line;
      if (opening && text === ")") {
        if (parentheses === 0) {
          tokens.push({ text: "", endLine, span: point });
          return { end, tokens };
        }

        parentheses--;
      } else if (text === "(") {
        parentheses++;
      }

      if (!/^[ \t\r\n]/.test(text) && !text.startsWith("//")) {
        if (++count > limits.tokens) {
          fail("limit", "Too many CUE tokens", span);
        }

        tokens.push({
          text,
          span,
          endLine,
          ...(literal && "value" in literal ? { value: literal.value } : {}),
          ...(literal && "bytes" in literal ? { bytes: literal.bytes } : {}),
          ...(literal && "byteParts" in literal ? { byteParts: literal.byteParts } : {}),
          ...(parts ? { parts } : {}),
        });
      }

      offset = end;
    }

    if (opening) {
      fail("syntax", "Unterminated CUE string interpolation", opening);
    }

    tokens.push({ text: "", endLine: line, span: location(offset) });
    return { end: offset, tokens };
  }

  return read(0, 0).tokens;
}

class Parser {
  private index = 0;
  private hasLetDeclarations = false;

  constructor(
    private readonly tokens: readonly Token[],
    private depth = 0,
  ) {}

  private peek(ahead = 0): Token {
    return this.tokens[this.index + ahead] ?? present(this.tokens.at(-1));
  }

  private take(): Token {
    const token = this.peek();
    if (token.text === "") {
      fail("syntax", "Unexpected end of CUE source", token.span);
    }

    this.index++;
    return token;
  }

  private accept(text: string): boolean {
    if (this.peek().text !== text) {
      return false;
    }

    this.index++;
    return true;
  }

  private expect(text: string): Token {
    const token = this.take();
    if (token.text !== text) {
      fail("syntax", `Expected ${text}, got ${token.text}`, token.span);
    }

    return token;
  }

  private sameLine(text: string): void {
    const token = this.peek();
    if (token.span.line !== this.tokens[this.index - 1]?.endLine) {
      fail("syntax", `Unexpected newline before ${text}`, token.span);
    }
  }

  private span(start: Span): Span {
    return { ...start, end: this.tokens[this.index - 1]?.span.end ?? start.end };
  }

  private interpolation(token: Token): Expr {
    const parts = present(token.parts).map((part) =>
      typeof part === "string" ? part : this.interpolationExpression(part),
    );
    return { kind: "interpolation", parts, span: token.span };
  }

  private interpolationExpression(tokens: readonly Token[]): Expr {
    const parser = new Parser(tokens, this.depth);
    const expression = parser.expression();
    this.hasLetDeclarations ||= parser.hasLetDeclarations;
    if (parser.peek().text !== "") {
      fail("syntax", "Expected the end of CUE interpolation", parser.peek().span);
    }

    return expression;
  }

  private string(token: Token): string {
    if (token.parts) {
      fail("unsupported", "Expected a static CUE string at this position", token.span);
    }

    return token.value ?? fail("syntax", "Expected a quoted string", token.span);
  }

  private fileLanguageVersion(source: string): CueFile["languageVersion"] {
    const token = this.peek();
    if (token.text !== "@version") return undefined;

    this.take();
    const opening = this.expect("(");
    if (opening.span.start !== token.span.end) {
      fail("syntax", "Expected '(' immediately after CUE @version", opening.span);
    }

    const argument = this.take();
    let end = argument.span.end;
    let version = argument.value ?? argument.bytes?.data;
    if (version === undefined) {
      const parts = [argument.text];
      while (this.peek().text !== ")") {
        const part = this.take();
        if (part.span.start !== end) fail("syntax", "Whitespace inside a CUE language version", part.span);

        parts.push(part.text);
        end = part.span.end;
      }

      version = parts.join("");
    }

    const closing = this.expect(")");
    const span = this.span(token.span);
    const whitespace = /^[ \t\r\n]*$/;
    if (
      !whitespace.test(source.slice(opening.span.end, argument.span.start)) ||
      !whitespace.test(source.slice(end, closing.span.start))
    ) {
      fail("syntax", "Only whitespace may surround the CUE @version argument", span);
    }

    const canonical =
      /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
        version,
      );
    if (canonical === null || canonical[1]?.split(".").some((part) => /^0[0-9]+$/.test(part)) === true) {
      fail("syntax", "Expected a CUE language version in @version(vMAJOR.MINOR.PATCH)", span);
    }

    this.separator("");

    return { version, span };
  }

  file(source: string): CueFile {
    const start = this.peek().span;
    const languageVersion = this.fileLanguageVersion(source);
    let packageName: string | undefined;
    if (this.accept("package")) {
      this.sameLine("a package name");
      const name = this.take();
      if (name.text !== "_" && !identifier.test(name.text)) {
        fail("syntax", "Expected package name", name.span);
      }

      if (name.text !== "_") packageName = name.text;

      this.separator("");
    }

    const imports: ImportDeclaration[] = [];
    while (this.accept("import")) {
      this.sameLine("an import path or group");
      if (this.accept("(")) {
        while (this.peek().text !== ")") {
          imports.push(this.importSpec());
          this.separator(")");
        }

        this.expect(")");
      } else {
        imports.push(this.importSpec());
      }

      this.separator("");
    }

    const declarations = this.declarations("");

    return {
      span: this.span(start),
      packageName,
      ...(languageVersion === undefined ? {} : { languageVersion }),
      imports,
      declarations,
      ...(this.hasLetDeclarations ? { hasLetDeclarations: true } : {}),
    };
  }

  private importSpec(): ImportDeclaration {
    const start = this.take();
    const alias = start.value === undefined && identifier.test(start.text) ? start.text : undefined;
    if (alias !== undefined) {
      this.sameLine("the import path");
    }

    const token = alias === undefined ? start : this.take();
    if (token.value === undefined || !token.text.startsWith('"') || token.text.startsWith('"""')) {
      fail("syntax", "Expected a quoted CUE import path", token.span);
    }

    return { path: token.value, ...(alias === undefined ? {} : { alias }), span: this.span(start.span) };
  }

  private separator(end: string): void {
    if (this.accept(",") || this.peek().text === end) {
      return;
    }

    const previous = this.tokens[this.index - 1];
    if (previous && previous.endLine < this.peek().span.line) {
      return;
    }

    fail("syntax", "Expected a comma or newline", this.peek().span);
  }

  private declarations(end: string): Declaration[] {
    const declarations: Declaration[] = [];
    while (this.peek().text !== end) {
      if (!this.startsDeclaration()) {
        const start = this.peek().span;
        const value = this.expression();
        const span = this.span(start);
        if (end !== "" && value.kind === "reference" && value.selectors === undefined && definition.test(value.name)) {
          declarations.push({ kind: "embedding", name: value.name, value, span });
        } else {
          declarations.push({ kind: end === "" ? "fileEmbedding" : "structEmbedding", value, span });
        }
      } else {
        declarations.push(this.declaration());
      }

      this.separator(end);
    }
    if (end !== "") {
      this.expect(end);
    }

    return declarations;
  }

  private declaration(): Declaration {
    const start = this.peek().text;
    if ((start === "for" || start === "if") && this.peek().value === undefined) {
      return this.comprehension();
    }

    const token = this.take();
    const { text, span } = token;
    if (text === "...") return { kind: "ellipsis", span };

    if (text === "let" && token.value === undefined) {
      this.sameLine("let binding");
      const name = this.comprehensionBinding();
      if (name === "_") {
        fail("reference", "A CUE let cannot bind _", span);
      }

      this.sameLine("=");
      this.expect("=");
      const value = this.expression();
      this.hasLetDeclarations = true;
      return { kind: "let", name, value, span: this.span(span) };
    }

    if (text === "[") {
      const name = this.peek();
      const binding = this.peek(1).text === "=" ? { name: this.take().text, span: name.span } : undefined;
      if (binding !== undefined) {
        if (name.value !== undefined || !identifier.test(binding.name) || specialBindingNames.has(binding.name)) {
          fail("unsupported", "Expected an ordinary CUE label binding identifier", name.span);
        }

        this.expect("=");
      }

      const label = this.labelExpression();
      if (this.peek().text !== "]") {
        fail("unsupported", "Unsupported CUE label pattern or binding", this.peek().span);
      }

      this.expect("]");
      this.sameLine(":");
      this.expect(":");
      const value = this.fieldValue();
      return { kind: "pattern", label, ...(binding === undefined ? {} : { binding }), value, span: this.span(span) };
    }

    if (text === "(") {
      const label = this.expression();
      this.sameLine(")");
      this.expect(")");
      const presence = this.fieldPresence();
      const value = this.fieldValue();

      return { kind: "dynamicField", label, presence, value, span: this.span(span) };
    }

    if (token.parts) {
      const label = this.interpolation(token);
      const presence = this.fieldPresence();
      const value = this.fieldValue();

      return { kind: "dynamicField", label, presence, value, span: this.span(span) };
    }

    if (isScopedMember(text)) {
      const hidden = hiddenField.test(text);
      if (!isHiddenName(text) && this.peek().text !== ":") {
        fail("syntax", "A CUE definition declaration needs a colon", this.peek().span);
      }

      const presence = this.fieldPresence();
      const value = this.fieldValue();

      return {
        kind: "definition",
        name: text,
        value,
        ...(hidden ? { hiddenField: true } : {}),
        ...(presence === "regular" ? {} : { hiddenPresence: presence }),
        span: this.span(span),
      };
    }

    const quoted = token.value !== undefined;
    if (
      !quoted &&
      (!identifier.test(text) || ["import", "let", "for", "if", "package", "true", "false", "null"].includes(text))
    ) {
      fail("unsupported", `Unsupported declaration ${text}`, span);
    }

    if (!quoted && ["int", "float", "number", "string", "bool"].includes(text)) {
      fail("unsupported", "Shadowing a predeclared CUE type is unsupported", span);
    }

    const name = quoted ? this.fieldName(this.string(token), span) : text;
    const presence = this.fieldPresence();
    const value = this.fieldValue();

    return { kind: "field", name, presence, quoted, value, span: this.span(span) };
  }

  private fieldValue(): Expr {
    const token = this.peek();
    const label = identifier.test(token.text) || isScopedMember(token.text) || token.value !== undefined;
    if (!label || ![":", "!", "?"].includes(this.peek(1).text)) return this.expression();

    if (++this.depth > limits.depth) fail("limit", "CUE shorthand field nesting limit exceeded", token.span);

    const child = this.declaration();
    this.depth--;
    return { kind: "struct", declarations: [child], span: child.span };
  }

  private fieldName(name: string, span: Span): string {
    const normalized = normalizeFieldName(name);
    return normalized ?? fail("unsupported", streamSafeLabelLimit, span);
  }

  private fieldPresence(): Presence {
    this.sameLine("field marker or colon");
    let presence: Presence = "regular";
    if (this.accept("!")) {
      presence = "required";
    } else if (this.accept("?")) {
      presence = "optional";
    }

    this.expect(":");

    return presence;
  }

  private expression(): Expr {
    if (++this.depth > limits.depth) {
      fail("limit", "CUE syntax nesting limit exceeded", this.peek().span);
    }

    const expression = this.sequence("or", "|", () =>
      this.sequence("and", "&", () =>
        this.sequence("logicalOr", "||", () => this.sequence("logicalAnd", "&&", () => this.comparison())),
      ),
    );
    this.depth--;
    return expression;
  }

  private sequence<T extends Expr | LabelPattern, K extends "or" | "and" | "logicalOr" | "logicalAnd">(
    kind: K,
    operator: string,
    read: () => T,
  ): T | { readonly kind: K; readonly values: readonly T[]; readonly span: Span } {
    const first = read();
    const values = [first];
    while (this.peek().span.line === this.tokens[this.index - 1]?.endLine && this.accept(operator)) {
      values.push(read());
    }
    return values.length === 1 ? first : { kind, values, span: this.span(first.span) };
  }

  private comparison(): Expr {
    const read = () => this.arithmetic("+", "-", () => this.arithmetic("*", "/", () => this.unary()));
    const first = read();
    let terms: ComparisonTerm[] | undefined;
    while (this.peek().span.line === this.tokens[this.index - 1]?.endLine) {
      const { text, span } = this.peek();
      switch (text) {
        case "==":
        case "!=":
        case "<":
        case "<=":
        case ">":
        case ">=":
        case "=~":
        case "!~":
          this.take();
          (terms ??= []).push({ op: text, value: read(), span });
          continue;
        default:
          break;
      }
      break;
    }

    return terms ? { kind: "comparison", first, terms, span: this.span(first.span) } : first;
  }

  private arithmetic(firstOperator: ArithmeticOperator, secondOperator: ArithmeticOperator, read: () => Expr): Expr {
    const first = read();
    let terms: ArithmeticTerm[] | undefined;
    while (this.peek().span.line === this.tokens[this.index - 1]?.endLine) {
      const { text, span } = this.peek();
      if (text !== firstOperator && text !== secondOperator) {
        break;
      }

      this.take();
      const value = read();
      (terms ??= []).push({ op: text, value, span });
    }

    return terms ? { kind: "arithmetic", first, terms, span: this.span(first.span) } : first;
  }

  private unary(): Expr {
    const { text, span } = this.peek();
    if (text !== "+" && text !== "-" && text !== "!") {
      return this.primary();
    }

    if (++this.depth > limits.depth) {
      fail("limit", "CUE syntax nesting limit exceeded", span);
    }

    this.take();
    const operand = this.unary();
    this.depth--;
    if (text === "!") {
      return { kind: "not", value: operand, span: this.span(span) };
    }

    if (operand.kind === "literal" && isNumeric(operand.value)) {
      if (text === "+" || operand.value === 0) {
        return { ...operand, span: this.span(span) };
      }

      const numberText = operand.numberText;

      return {
        ...operand,
        value: negateNumeric(operand.value),
        span: this.span(span),
        ...(numberText === undefined
          ? {}
          : { numberText: numberText.startsWith("-") ? numberText.slice(1) : "-" + numberText }),
      };
    }

    return { kind: "sign", op: text, value: operand, span: this.span(span) };
  }

  private labelExpression(): LabelPattern {
    if (++this.depth > limits.depth) {
      fail("limit", "CUE syntax nesting limit exceeded", this.peek().span);
    }

    const expression = this.sequence("or", "|", () => this.sequence("and", "&", () => this.labelPrimary()));
    this.depth--;

    return expression;
  }

  private labelPrimary(): LabelPattern {
    const { text, value, span } = this.take();
    switch (text) {
      case "string":
      case "_":
        return { kind: "all", span };
      case "_|_":
        return { kind: "none", span };
      case "(": {
        const pattern = this.labelExpression();
        this.sameLine(")");
        this.expect(")");

        return { ...pattern, span: this.span(span) };
      }
      case "=~":
      case "!~":
      case "!=": {
        const operand = this.string(this.take());
        const range = this.span(span);
        const pattern: LabelPattern = { kind: text === "!=" ? "literal" : "regex", text: operand, span: range };

        return text === "=~" ? pattern : { kind: "not", value: pattern, span: range };
      }
      default:
        if (value !== undefined) {
          return { kind: "literal", text: value, span };
        }

        fail("unsupported", "Unsupported CUE label pattern", span);
    }
  }

  private primary(): Expr {
    return this.postfix(this.operand());
  }

  private postfix(operand: Expr): Expr {
    const selectors: Selector[] =
      operand.kind === "reference" || operand.kind === "selection" ? [...(operand.selectors ?? [])] : [];
    while (this.hasSelector()) {
      const operator = this.take();
      if (selectors.length >= limits.depth) {
        fail("limit", "CUE selector depth limit exceeded", operator.span);
      }

      if (operator.text === "[") {
        selectors.push(this.bracketSelector(operator.span));
      } else {
        const label = this.take();
        if (
          !identifier.test(label.text) &&
          !isScopedMember(label.text) &&
          (label.value === undefined || !label.text.startsWith('"') || label.text.startsWith('"""'))
        ) {
          fail("unsupported", "A CUE field selector must use a static label", label.span);
        }

        selectors.push({
          name: label.value === undefined ? label.text : this.fieldName(label.value, label.span),
          span: label.span,
          ...(isScopedMember(label.text) ? { definition: true } : {}),
        });
      }
    }

    const span = this.span(operand.span);
    let value = operand;
    if (selectors.length > 0) {
      value =
        operand.kind === "reference" || operand.kind === "selection"
          ? { ...operand, selectors, span }
          : { kind: "selection", value: operand, selectors, span };
    }

    if (this.peek().span.line !== this.tokens[this.index - 1]?.endLine || !this.accept("(")) {
      return value;
    }

    if (value.kind !== "reference" || value.selectors?.length !== 1) {
      fail("unsupported", "Only qualified CUE standard-library calls are supported", span);
    }

    const args = this.callArguments();
    return this.postfix({ kind: "call", callee: value, arguments: args, span: this.span(span) });
  }

  private callArguments(): readonly Expr[] {
    const args: Expr[] = [];
    while (this.peek().text !== ")") {
      args.push(this.expression());
      this.separator(")");
    }

    this.expect(")");
    return args;
  }

  private bracketSelector(span: Span): Selector {
    const start = this.peek().text === ":" ? undefined : this.expression();
    if (this.accept(":")) {
      const end = this.peek().text === "]" ? undefined : this.expression();
      if (end) {
        this.sameLine("]");
      }

      this.expect("]");

      return { kind: "slice", start, end, span: this.span(span) };
    }

    this.accept(",");
    this.expect("]");

    return { index: present(start), span: this.span(span) };
  }

  private hasSelector(): boolean {
    const next = this.peek();

    return next.span.line === this.tokens[this.index - 1]?.endLine && (next.text === "." || next.text === "[");
  }

  private operand(): Expr {
    const token = this.take();
    const { text, span } = token;
    if (text.startsWith("@version")) fail("syntax", "CUE @version must appear once, at the start of the file", span);

    switch (text) {
      case "{": {
        const declarations = this.declarations("}");
        return { kind: "struct", declarations, span: this.span(span) };
      }
      case "[":
        return this.list(span);
      case "(": {
        const value = this.expression();
        this.sameLine(")");
        this.expect(")");
        if (value.kind === "default") {
          fail("syntax", "Default markers must be immediate disjunction alternatives", value.span);
        }

        return { ...value, span: this.span(span) };
      }
      case "div":
      case "mod":
      case "quo":
      case "rem":
        return this.integerOperation(text, span);
      case "len":
      case "and":
      case "or":
      case "__len":
      case "__and":
      case "__or": {
        const predeclared = text.startsWith("__");
        if (this.peek().span.line !== token.endLine || !this.accept("(")) {
          if (predeclared) {
            fail("unsupported", "Bare CUE builtin values are unsupported", span);
          }

          return { kind: "reference", name: text, span };
        }

        const args = this.callArguments();
        const name = text === "len" || text === "and" || text === "or" ? text : builtinAliases[text];

        return {
          kind: "builtin",
          name,
          arguments: args,
          ...(predeclared ? { predeclared: true } : {}),
          span: this.span(span),
        };
      }
      case "close": {
        if (this.peek().span.line !== span.line || !this.accept("(")) {
          return { kind: "reference", name: text, span };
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

        if (++this.depth > limits.depth) {
          fail("limit", "CUE syntax nesting limit exceeded", span);
        }

        const value = this.unary();
        this.depth--;

        return { kind: "default", value, span: this.span(span) };
      }
      case "int":
      case "float":
      case "number":
      case "string":
      case "bool":
      case "_":
        return { kind: "primitive", type: text, span };
      case "_|_":
        return { kind: "bottom", span };
      case "null":
        return { kind: "literal", value: null, span };
      case "true":
      case "false":
        return { kind: "literal", value: text === "true", span };
      case "=~":
      case "!~": {
        if (++this.depth > limits.depth) {
          fail("limit", "CUE syntax nesting limit exceeded", span);
        }

        const operand = this.unary();
        this.depth--;
        const pattern = operand.kind === "literal" && typeof operand.value === "string" ? operand.value : operand;

        return { kind: "regex", pattern, span: this.span(span), ...(text === "!~" ? { negated: true } : {}) };
      }
      case "<":
      case "<=":
      case ">":
      case ">=": {
        if (++this.depth > limits.depth) {
          fail("limit", "CUE syntax nesting limit exceeded", span);
        }

        const operand = this.unary();
        this.depth--;
        const value = operand.kind === "literal" && isNumeric(operand.value) ? operand.value : operand;

        return { kind: "bound", op: text satisfies Bound, value, span: this.span(span) };
      }
      default:
        if (identifier.test(text) || isScopedMember(text) || (text.startsWith("__") && predeclaredType(text))) {
          return { kind: "reference", name: text, span };
        }

        if (token.parts) {
          return this.interpolation(token);
        }

        if (token.value !== undefined) {
          return { kind: "literal", value: token.value, span };
        }

        if (token.bytes !== undefined) {
          return { kind: "literal", value: token.bytes, span };
        }

        if (token.byteParts !== undefined) {
          return {
            kind: "byteInterpolation",
            span,
            parts: token.byteParts.map((part) =>
              part instanceof CueBytes ? part : this.interpolationExpression(part),
            ),
          };
        }

        if (/^(?:\d|\.\d)/.test(text)) {
          const { value, numberText } = parseNumeric(text, span);

          return { kind: "literal", value, span, ...(numberText === undefined ? {} : { decimal: true, numberText }) };
        }

        fail("unsupported", `Unsupported CUE expression ${text}`, span);
    }
  }
  private list(span: Span): Expr {
    const prefix: Expr[] = [];
    let generated: ListItem[] | undefined;
    let rest: Expr | undefined;
    while (this.peek().text !== "]") {
      if (this.accept("...")) {
        rest = this.expression();
        this.accept(",");
        break;
      }

      const text = this.peek().text;
      if (text === "for" || text === "if") {
        (generated ??= [...prefix]).push(this.comprehension());
      } else {
        (generated ?? prefix).push(this.expression());
      }

      this.separator("]");
    }

    this.expect("]");
    const range = this.span(span);

    return generated
      ? { kind: "comprehensionList", prefix: generated, rest, span: range }
      : { kind: "list", prefix, rest, span: range };
  }

  private comprehensionBinding(): string {
    const token = this.take();
    const { text } = token;
    if (
      (text !== "_" && !identifier.test(text)) ||
      [
        "if",
        "for",
        "in",
        "let",
        "else",
        "true",
        "false",
        "null",
        "package",
        "import",
        "int",
        "float",
        "number",
        "string",
        "bool",
        "close",
        "div",
        "mod",
        "quo",
        "rem",
      ].includes(text)
    ) {
      fail("unsupported", "Unsupported CUE comprehension binding", token.span);
    }

    return text;
  }

  private comprehension(): Comprehension {
    const span = this.peek().span;
    if (++this.depth > limits.depth) {
      fail("limit", "CUE comprehension nesting limit exceeded", span);
    }

    const clauses: ComprehensionClause[] = [];
    while (this.peek().text !== "{") {
      const token = this.take();
      switch (token.text) {
        case "for": {
          this.sameLine("comprehension binding");
          const first = this.comprehensionBinding();
          const hasKey = this.accept(",");
          const name = hasKey ? this.comprehensionBinding() : first;
          this.sameLine("in");
          this.expect("in");
          this.sameLine("comprehension source");
          const source = this.expression();
          clauses.push({ kind: "for", key: hasKey ? first : undefined, name, source, span: this.span(token.span) });
          break;
        }
        case "if": {
          this.sameLine("comprehension guard");
          const condition = this.expression();
          clauses.push({ kind: "if", condition, span: this.span(token.span) });
          break;
        }
        case "let": {
          this.sameLine("comprehension binding");
          const name = this.comprehensionBinding();
          this.sameLine("=");
          this.expect("=");
          const value = this.expression();
          clauses.push({ kind: "let", name, value, span: this.span(token.span) });
          break;
        }
        default:
          fail("syntax", "Expected a CUE comprehension clause or body", token.span);
      }

      if (clauses.length > limits.depth) {
        fail("limit", "CUE comprehension clause limit exceeded", token.span);
      }

      this.accept(",");
    }

    const body = this.comprehensionBody(this.expect("{").span);
    if (this.peek().text === "else") {
      fail("unsupported", "CUE comprehension else clauses are unsupported", this.peek().span);
    }

    this.depth--;
    return { kind: "comprehension", clauses, body, span: this.span(span) };
  }

  private comprehensionBody(span: Span): Expr {
    const declarations: Declaration[] = [];
    const embeddings: Expr[] = [];
    while (this.peek().text !== "}") {
      if (this.startsDeclaration()) {
        declarations.push(this.declaration());
      } else {
        embeddings.push(this.expression());
      }

      this.separator("}");
    }

    this.expect("}");
    const range = this.span(span);
    if (embeddings.length === 0) {
      return { kind: "struct", declarations, span: range };
    }

    if (declarations.length > 0) {
      fail("unsupported", "Mixing fields and embedded expressions in a CUE comprehension body is unsupported", range);
    }

    return embeddings.length === 1
      ? present(embeddings[0])
      : { kind: "embeddingGroup", values: embeddings, span: range };
  }

  private startsDeclaration(): boolean {
    const first = this.peek().text;
    if (first === "for" || first === "if" || first === "let" || first === "...") return true;

    if (first === "[" || first === "(") {
      let depth = 0;
      for (let offset = 0; ; offset++) {
        const token = this.peek(offset);
        switch (token.text) {
          case "[":
          case "(":
          case "{":
            depth++;
            break;
          case "]":
          case ")":
          case "}":
            if (--depth === 0) {
              return [":", "!", "?"].includes(this.peek(offset + 1).text);
            }

            break;
          case "":
            return false;
          default:
            break;
        }
      }
    }

    const token = this.peek();

    return (
      (identifier.test(first) || isScopedMember(first) || token.value !== undefined || token.parts !== undefined) &&
      [":", "!", "?"].includes(this.peek(1).text)
    );
  }

  private integerOperation(op: IntegerOperator, span: Span): Expr {
    if (this.peek().span.line !== span.line || !this.accept("(")) {
      return { kind: "reference", name: op, span };
    }

    const left = this.expression();
    this.separator(")");
    const right = this.expression();
    this.accept(",");
    this.expect(")");

    return { kind: "integerArithmetic", op, left, right, span: this.span(span) };
  }
}

/** Parse source text with source coordinates. This stage performs no evaluation. */
export function parse(source: string, file = "<input>"): CueFile {
  return new Parser(tokenize(source, file)).file(source);
}
