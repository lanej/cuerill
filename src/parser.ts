import { fail, limits, wellFormed, present } from "./ast.js";
import type { Bound, CueFile, Declaration, Expr, FieldSelector, Presence, Span } from "./ast.js";

interface Token {
  readonly text: string;
  readonly span: Span;
}

const identifier = /^[A-Za-z][A-Za-z_0-9]*$/;
const definition = /^#[A-Za-z_][A-Za-z_0-9]*$/;
const lexeme =
  /[ \t\r\n]+|\/\/[^\r\n]*|"(?:[^"\\\r\n]|\\.)*"|#[A-Za-z_][A-Za-z_0-9]*|[A-Za-z_][A-Za-z_0-9]*|-?(?:\d[\d_]*(?:\.(?!\.)[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?|\.\.\.|=~|!~|!=|>=|<=|<-|[{}[\]():,!?&|<>*.]/gy;

const integerLiteral = /^-?(?:0|[1-9](?:_?\d)*)$/;
const decimalLiteral = /^-?(?:(?!0_)\d(?:_?\d)*(?:\.(?:_?\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?_?\d(?:_?\d)*)?$/;

function decimalKey(text: string): string {
  const parts = text.toLowerCase().split("e");
  const mantissa = present(parts[0]);
  const point = mantissa.indexOf(".");
  const coefficient = mantissa.replace(".", "").replace(/^-?0*/, "");
  const digits = coefficient.replace(/0+$/, "");
  const scale =
    (point < 0 ? 0 : mantissa.length - point - 1) - Number(parts[1] ?? 0) + digits.length - coefficient.length;

  return digits.length === 0 ? "0" : (text.startsWith("-") ? "-" : "") + digits + ":" + String(scale);
}

function tokenize(source: string, file: string): Token[] {
  const tokens: Token[] = [];
  let offset = 0;
  let line = 1;
  let column = 1;
  if (source.length > limits.source) {
    fail("limit", "CUE source is too large", { file, start: 0, end: 0, line, column });
  }

  while (offset < source.length) {
    lexeme.lastIndex = offset;
    const match = lexeme.exec(source);
    const span = { file, start: offset, end: lexeme.lastIndex, line, column };
    if (!match) {
      fail("unsupported", `Unsupported CUE token ${JSON.stringify(source[offset])}`, { ...span, end: offset + 1 });
    }

    const text = match[0];
    if (!/^[ \t\r\n/]/.test(text)) {
      tokens.push({ text, span });
    }

    if (tokens.length > limits.tokens) {
      fail("limit", "Too many CUE tokens", span);
    }

    for (const char of text) {
      if (char === "\n") {
        line++;
        column = 1;
      } else {
        column += char.length;
      }
    }
    offset = lexeme.lastIndex;
  }
  tokens.push({ text: "", span: { file, start: offset, end: offset, line, column } });
  return tokens;
}

class Parser {
  private index = 0;
  private depth = 0;

  constructor(private readonly tokens: readonly Token[]) {}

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
    if (token.span.line !== this.tokens[this.index - 1]?.span.line) {
      fail("syntax", `Unexpected newline before ${text}`, token.span);
    }
  }

  private span(start: Span): Span {
    return { ...start, end: this.tokens[this.index - 1]?.span.end ?? start.end };
  }

  private string(token: Token): string {
    if (!token.text.startsWith('"')) {
      fail("syntax", "Expected a quoted string", token.span);
    }
    // JSON escapes form an intentionally narrow subset of CUE string escapes.

    let value: unknown;
    try {
      value = JSON.parse(token.text);
    } catch {
      fail("unsupported", "Unsupported CUE string escape", token.span);
    }
    if (
      typeof value !== "string" ||
      token.text.includes("\uFEFF") ||
      !wellFormed(value) ||
      /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(token.text)
    ) {
      fail("unsupported", "Unsupported CUE Unicode escape or byte order mark", token.span);
    }

    return value;
  }

  private numeric(token: Token): { value: number; decimal: boolean } {
    if (token.text.length > 512) {
      fail("limit", "CUE numeric literal exceeds 512 source characters", token.span);
    }

    const decimal = /[.eE]/.test(token.text);
    if (!(decimal ? decimalLiteral : integerLiteral).test(token.text)) {
      fail("unsupported", "Expected a base-10 numeric literal", token.span);
    }

    const spelling = token.text.replaceAll("_", "");
    if (decimal) {
      const exponent = Number(spelling.split(/[eE]/)[1] ?? 0);
      if (exponent < -2147483648 || exponent > 2147483647) {
        fail("unsupported", "CUE exponent exceeds the supported range", token.span);
      }
    }

    const value = Number(spelling);
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      fail("unsupported", "Numeric literal exceeds the supported JavaScript range", token.span);
    }

    if (decimal && decimalKey(spelling) !== decimalKey(String(value))) {
      fail("unsupported", "CUE decimal cannot round-trip through a JavaScript number", token.span);
    }

    return { value: value === 0 ? 0 : value, decimal };
  }

  file(): CueFile {
    const start = this.peek().span;
    let packageName: string | undefined;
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

  private separator(end: string): void {
    if (this.accept(",") || this.peek().text === end) {
      return;
    }

    const previous = this.tokens[this.index - 1];
    if (previous && previous.span.line < this.peek().span.line) {
      return;
    }

    fail("syntax", "Expected a comma or newline", this.peek().span);
  }

  private declarations(end: string): Declaration[] {
    const declarations: Declaration[] = [];
    while (this.peek().text !== end) {
      declarations.push(this.declaration());
      this.separator(end);
    }
    if (end !== "") {
      this.expect(end);
    }

    return declarations;
  }

  private declaration(): Declaration {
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

    const quoted = text.startsWith('"');
    if (
      !quoted &&
      (!identifier.test(text) || ["import", "let", "for", "if", "package", "true", "false", "null"].includes(text))
    ) {
      fail("unsupported", `Unsupported declaration ${text}`, span);
    }

    if (!quoted && ["int", "float", "number", "string", "bool"].includes(text)) {
      fail("unsupported", "Shadowing a predeclared CUE type is unsupported", span);
    }

    const name = quoted ? this.string(token) : text;
    this.sameLine("field marker or colon");
    let presence: Presence = "regular";
    if (this.accept("!")) {
      presence = "required";
    } else if (this.accept("?")) {
      presence = "optional";
    }

    this.expect(":");
    const value = this.expression();
    return { kind: "field", name, presence, quoted, value, span: this.span(span) };
  }

  private expression(): Expr {
    if (++this.depth > limits.depth) {
      fail("limit", "CUE syntax nesting limit exceeded", this.peek().span);
    }

    const expression = this.sequence("or", "|", () => this.sequence("and", "&", () => this.primary()));
    this.depth--;
    return expression;
  }

  private sequence(kind: "or" | "and", operator: string, read: () => Expr): Expr {
    const first = read();
    const values = [first];
    while (this.peek().span.line === this.tokens[this.index - 1]?.span.line && this.accept(operator)) {
      values.push(read());
    }
    return values.length === 1 ? first : { kind, values, span: this.span(first.span) };
  }

  private reference(name: string, span: Span): Expr {
    const selectors: FieldSelector[] = [];
    while (this.peek().span.line === this.tokens[this.index - 1]?.span.line && this.accept(".")) {
      const label = this.take();
      if (!identifier.test(label.text) && !label.text.startsWith('"')) {
        fail("unsupported", "A CUE field selector must use a static label", label.span);
      }

      if (selectors.length >= limits.depth) {
        fail("limit", "CUE selector depth limit exceeded", label.span);
      }

      selectors.push({ name: label.text.startsWith('"') ? this.string(label) : label.text, span: label.span });
    }

    return selectors.length > 0
      ? { kind: "reference", name, selectors, span: this.span(span) }
      : { kind: "reference", name, span };
  }

  private primary(): Expr {
    const token = this.take();
    const { text, span } = token;
    switch (text) {
      case "{": {
        const declarations = this.declarations("}");
        return { kind: "struct", declarations, span: this.span(span) };
      }
      case "[": {
        const prefix: Expr[] = [];
        let rest: Expr | undefined;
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
        const { value } = this.numeric(this.take());
        return { kind: "bound", op: text satisfies Bound, value, span: this.span(span) };
      }
      default:
        if (identifier.test(text) || definition.test(text)) {
          return this.reference(text, span);
        }

        if (text.startsWith('"')) {
          return { kind: "literal", value: this.string(token), span };
        }

        if (/^-?(?:\d|\.\d)/.test(text)) {
          const { value, decimal } = this.numeric(token);

          return { kind: "literal", value, span, ...(decimal ? { decimal: true } : {}) };
        }

        fail("unsupported", `Unsupported CUE expression ${text}`, span);
    }
  }
}

/** Parse source text with source coordinates. This stage performs no evaluation. */
export function parse(source: string, file = "<input>"): CueFile {
  return new Parser(tokenize(source, file)).file();
}
