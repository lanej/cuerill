import { fail, limits } from "./ast.js";
import type { Span } from "./ast.js";
import { conflictingFileVersion } from "./load-package.js";
import type { ModuleLanguageVersion, Source } from "./load-package.js";
import { numericToken, parseNumeric } from "./numeric.js";
import { parse } from "./parser.js";
import { scanString } from "./string.js";
import type { Budget } from "./value.js";

export const packageIdentifier = /^[A-Za-z][A-Za-z_0-9]*$/;
const tagName = /^(?:_?#(?:[\p{L}_$][\p{L}\p{Nd}_$]*)?|[\p{L}_$][\p{L}\p{Nd}_$]*)$/u;
const nonTags = new Set(["true", "false", "null"]);
const delimiters = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);

export function isBuildTag(name: string): boolean {
  return tagName.test(name) && !nonTags.has(name);
}

interface AttributeToken {
  readonly name: string | undefined;
  readonly span: Span;
  readonly body: string;
}

interface Attribute extends AttributeToken {
  readonly separator: number | undefined;
}

export type PackageFile = { readonly name: string } & (
  | { readonly source: Source; readonly excludedBy?: never; readonly special?: boolean }
  | { readonly source?: never; readonly excludedBy: Span; readonly special?: never }
);

class BuildCondition {
  private readonly tokens =
    /[ \t\r]+|\n|\/\/[^\r\n]*|(?:_?#(?:[\p{L}_$][\p{L}\p{Nd}_$]*)?|[\p{L}_$][\p{L}\p{Nd}_$]*)|&&|\|\||[()!]/uy;
  private token = "";
  private newline = false;

  constructor(
    private readonly body: string,
    private readonly span: Span,
    private readonly tags: ReadonlySet<string>,
    private readonly budget: Budget,
  ) {
    this.next();
  }

  evaluate(): boolean {
    const value = this.or(0);
    if (this.token !== "") fail("syntax", "Expected the end of the CUE @if expression", this.span);

    return value;
  }

  private next(): void {
    this.newline = false;
    while (this.tokens.lastIndex < this.body.length) {
      const token = this.tokens.exec(this.body)?.[0];
      if (token === undefined) fail("syntax", "Invalid token in CUE @if expression", this.span);

      this.budget.consume(this.span, 1 + Math.ceil(token.length / 32));
      this.newline ||= token === "\n";
      if (!/^[ \t\r\n]/.test(token) && !token.startsWith("//")) {
        this.token = token;
        return;
      }
    }

    this.token = "";
  }

  private or(depth: number): boolean {
    let value = this.and(depth);
    while (!this.newline && this.token === "||") {
      this.next();
      const right = this.and(depth);
      value = value || right;
    }

    return value;
  }

  private and(depth: number): boolean {
    let value = this.unary(depth);
    while (!this.newline && this.token === "&&") {
      this.next();
      const right = this.unary(depth);
      value = value && right;
    }

    return value;
  }

  private unary(depth: number): boolean {
    if (depth > limits.depth) fail("limit", "CUE @if expression exceeds the nesting limit", this.span);

    const token = this.token;
    if (token === "!") {
      this.next();
      return !this.unary(depth + 1);
    }

    if (token === "(") {
      this.next();
      const value = this.or(depth + 1);
      if (this.newline || this.token !== ")") fail("syntax", "Expected ')' in CUE @if expression", this.span);

      this.next();
      return value;
    }

    if (!isBuildTag(token)) fail("syntax", "Expected a CUE build tag in @if", this.span);

    this.next();
    return this.tags.has(token);
  }
}

class ModuleHeader {
  private offset = 0;
  private line = 1;
  private column = 1;
  private readonly trivia = /(?:[ \t\r\n]+|\/\/[^\r\n]*)+/y;
  private readonly word = /[A-Za-z_][A-Za-z_0-9]*/y;
  private readonly attributeName = /[\p{L}\p{Nd}_$]+/uy;
  private readonly payloadToken = /[\p{L}\p{Nd}_$]+|[,:;.!?=<>*+\-/&|]/uy;
  private readonly lineEndToken = /_\|_|\.\.\.|[\p{L}\p{N}_#$]+|[;?]/uy;

  constructor(
    private readonly source: Source,
    private readonly budget: Budget,
  ) {}

  read(
    tags: ReadonlySet<string>,
    moduleVersion: ModuleLanguageVersion | undefined,
    versionOnly: boolean,
  ): PackageFile | undefined {
    const attributes: Attribute[] = [];
    this.skipTrivia();
    while (this.source.text[this.offset] === "@") attributes.push(this.attribute());

    this.checkVersion(attributes, moduleVersion);

    if (versionOnly) return undefined;

    let condition: Attribute | undefined;
    let ignore: Attribute | undefined;
    for (const attribute of attributes) {
      if (attribute.name === "ignore") {
        ignore = attribute;
        break;
      }

      if (attribute.name === "if") {
        if (condition !== undefined) fail("syntax", "Multiple CUE @if attributes", attribute.span);

        condition = attribute;
      }
    }

    const excluded =
      ignore ??
      (condition !== undefined && !new BuildCondition(condition.body, condition.span, tags, this.budget).evaluate()
        ? condition
        : undefined);
    if (excluded !== undefined) {
      // CUE still parses excluded source. Do not analyze its declarations or resolve its imports.
      const body = this.maskAttributes(attributes);
      const { packageName } = parse(body.text, body.file);
      return packageName === undefined ? undefined : { name: packageName, excludedBy: excluded.span };
    }

    const start = this.position();
    if (this.readWord() !== "package") {
      this.checkAnonymous(attributes, moduleVersion === undefined);
      return undefined;
    }

    this.skipTrivia();
    if (this.line !== start.line) fail("syntax", "Unexpected newline before CUE package name", this.position());

    const name = this.readWord();
    if (name === undefined) fail("syntax", "Expected CUE package name", this.position());

    if (name === "_") {
      this.checkAnonymous(attributes, moduleVersion === undefined);
      return undefined;
    }

    if (!packageIdentifier.test(name)) fail("unsupported", "Unsupported CUE package name", start);

    return { name, source: condition === undefined ? this.source : this.maskAttributes([condition]) };
  }

  private checkVersion(attributes: readonly Attribute[], moduleVersion: ModuleLanguageVersion | undefined): void {
    const version = attributes.find((attribute) => attribute.name === "version");
    if (version !== undefined) {
      if (version !== attributes[0]) fail("syntax", "CUE @version must be the first file attribute", version.span);

      parse(this.source.text.slice(0, version.span.end), this.source.file);
      const repeated = attributes.slice(1).find((attribute) => attribute.name === "version");
      if (repeated !== undefined) fail("syntax", "Repeated CUE @version attribute", repeated.span);
    }

    this.checkVersionBody();
    if (version !== undefined && moduleVersion !== undefined) conflictingFileVersion(version.span, moduleVersion);
  }

  private checkVersionBody(): void {
    const last = this.source.text.lastIndexOf("@version(");
    if (last < this.offset) return;

    // Inspect declaration boundaries without evaluating or composing the file.
    const start = this.position();
    this.scanVersionBody(0, start, last);
    this.offset = start.start;
    this.line = start.line;
    this.column = start.column;
  }

  private scanVersionBody(depth: number, opening: Span, last: number, closing?: string): void {
    if (depth > limits.depth) fail("limit", "CUE version inspection exceeds the nesting limit", opening);

    const text = this.source.text;
    let declaration = true;
    let canEndLine = false;
    let field = false;
    while (this.offset <= last) {
      const previousLine = this.line;
      this.skipTrivia();
      if (this.offset > last) break;

      const char = text[this.offset];
      if (char === undefined) break;

      if (closing !== undefined && char === closing) {
        this.advance(this.offset + 1);
        return;
      }

      // CUE inserts a comma at a newline after a token that can end a declaration.
      declaration ||= canEndLine && this.line > previousLine;
      if (declaration) field = false;

      const span = this.position();
      if (char === "@") {
        const attribute = this.attributeToken(depth, true);
        if (depth === 0 && attribute.name === "version" && (!field || !canEndLine)) {
          fail("syntax", "CUE @version must be the first file attribute", attribute.span);
        }

        canEndLine = true;
      } else {
        field ||= char === ":";
        canEndLine = this.scanVersionToken(char, span, depth);
      }

      declaration = char === ",";
    }

    if (closing !== undefined) fail("syntax", `Expected '${closing}' when checking CUE version placement`, opening);
  }

  private scanVersionToken(char: string, span: Span, depth: number): boolean {
    const text = this.source.text;
    if (char === '"' || char === "'" || char === "#") {
      const literal = scanString(
        text,
        span,
        (_marker, start) => {
          this.advance(start);
          this.scanVersionBody(depth + 1, span, text.length, ")");
          return { end: this.offset, tokens: undefined };
        },
        "lexical",
      );
      if (literal !== undefined) {
        this.advance(literal.end);
        return true;
      }
    }

    const closing = delimiters.get(char);
    if (closing !== undefined) {
      this.advance(this.offset + 1);
      this.scanVersionBody(depth + 1, span, text.length, closing);
      return true;
    }

    numericToken.lastIndex = this.offset;
    if (numericToken.test(text)) {
      this.advance(numericToken.lastIndex);
      return true;
    }

    this.lineEndToken.lastIndex = this.offset;
    const token = this.lineEndToken.exec(text)?.[0];
    this.advance(token === undefined ? this.offset + 1 : this.lineEndToken.lastIndex);
    return token !== undefined;
  }

  private checkAnonymous(attributes: readonly Attribute[], checkSyntax: boolean): void {
    if (checkSyntax) {
      const body = this.maskAttributes(attributes);
      parse(body.text, body.file);
    }
  }

  private maskAttributes(attributes: readonly Attribute[]): Source {
    const original = this.source.text;
    const parts: string[] = [];
    let start = 0;
    for (const { span, separator } of attributes) {
      const { start: first, end } = span;
      // Blank the attribute without changing diagnostic offsets or lines.
      parts.push(original.slice(start, first), original.slice(first, end).replace(/[^\r\n]/g, " "));
      start = end;
      if (separator !== undefined) {
        parts.push(original.slice(end, separator), " ");
        start = separator + 1;
      }
    }

    parts.push(original.slice(start));
    return { ...this.source, text: parts.join("") };
  }

  private position(): Span {
    return { file: this.source.file, start: this.offset, end: this.offset, line: this.line, column: this.column };
  }

  private advance(end: number): void {
    while (this.offset < end) {
      if (this.source.text[this.offset++] === "\n") {
        this.line++;
        this.column = 1;
      } else {
        this.column++;
      }
    }
  }

  private skipTrivia(): void {
    this.trivia.lastIndex = this.offset;
    if (this.trivia.test(this.source.text)) this.advance(this.trivia.lastIndex);
  }

  private readWord(): string | undefined {
    this.word.lastIndex = this.offset;
    const name = this.word.exec(this.source.text)?.[0];
    if (name !== undefined) this.advance(this.word.lastIndex);

    return name;
  }

  private attribute(): Attribute {
    const attribute = this.attributeToken(0);
    const endLine = this.line;
    this.skipTrivia();
    const separator = this.source.text[this.offset] === "," ? this.offset : undefined;
    if (separator !== undefined) {
      this.advance(separator + 1);
      this.skipTrivia();
    } else if (this.line === endLine && this.offset < this.source.text.length) {
      fail("syntax", "Expected a newline or comma after CUE file attribute", this.position());
    }

    return { ...attribute, separator };
  }

  private attributeToken(depth: number, lexical = false): AttributeToken {
    const start = this.position();
    this.budget.consume(start);
    this.advance(this.offset + 1);
    this.attributeName.lastIndex = this.offset;
    const name = this.attributeName.exec(this.source.text)?.[0];
    if (name === undefined) fail("syntax", "Expected a CUE file attribute name", start);

    const nameEnd = this.attributeName.lastIndex;
    this.advance(nameEnd);
    this.skipTrivia();
    if (this.source.text[this.offset] !== "(") {
      fail("syntax", "Expected CUE file attribute followed by '('", start);
    }

    const bodyStart = this.offset + 1;
    this.advance(bodyStart);
    if (lexical) {
      this.scanVersionBody(depth + 1, start, this.source.text.length, ")");
    } else {
      this.attributeBody(start, ")", depth);
    }

    const body = lexical ? "" : this.source.text.slice(bodyStart, this.offset - 1);
    const span = { ...start, end: this.offset };
    // Attribute keys include any whitespace before '(' in the CUE loader.
    return { name: nameEnd === bodyStart - 1 ? name : undefined, span, body };
  }

  private attributeBody(start: Span, closing: string, depth: number): void {
    if (depth > limits.depth) fail("limit", "CUE file attribute exceeds the nesting limit", start);

    const text = this.source.text;
    while (this.offset < text.length) {
      this.skipTrivia();
      const char = text[this.offset];
      if (char === undefined) break;

      if (char === closing) {
        this.advance(this.offset + 1);
        return;
      }

      if (char === ")" || char === "]" || char === "}") {
        fail("syntax", `Unexpected '${char}' in CUE file attribute`, this.position());
      }

      if (char === '"' || char === "'" || char === "#") {
        const literal = scanString(text, this.position(), () =>
          fail("syntax", "CUE file attributes cannot contain string interpolation", this.position()),
        );
        if (literal !== undefined) {
          this.advance(literal.end);
          continue;
        }
      }

      numericToken.lastIndex = this.offset;
      const number = numericToken.exec(text)?.[0];
      if (number !== undefined) {
        const point = this.position();
        const span = { ...point, end: numericToken.lastIndex };
        if (/[eE][+-]?$/.test(number) && !/^0[xX]/.test(number)) {
          fail("syntax", "Incomplete CUE numeric exponent in file attribute", span);
        }

        parseNumeric(number, span);
        this.advance(span.end);
        continue;
      }

      const nested = delimiters.get(char);
      if (nested !== undefined) {
        this.advance(this.offset + 1);
        this.attributeBody(start, nested, depth + 1);
      } else if (char === "#") {
        while (text[this.offset] === "#") this.advance(this.offset + 1);
      } else if (char === "@") {
        this.attributeToken(depth + 1);
      } else {
        this.payloadToken.lastIndex = this.offset;
        if (!this.payloadToken.test(text)) fail("syntax", "Invalid token in CUE file attribute", this.position());

        this.advance(this.payloadToken.lastIndex);
      }
    }

    fail("syntax", `Expected '${closing}' in CUE file attribute`, start);
  }
}

export function readModuleHeader(
  source: Source,
  tags: ReadonlySet<string>,
  budget: Budget,
  moduleVersion: ModuleLanguageVersion | undefined,
  versionOnly: boolean,
): PackageFile | undefined {
  const start = { file: source.file, start: 0, end: 0, line: 1, column: 1 };
  budget.consume(start, 1 + Math.ceil(source.text.length / 32));
  const bom = source.text.indexOf("\uFEFF", 1);
  if (bom !== -1) {
    const prefix = source.text.slice(0, bom);
    const line = prefix.split("\n").length;
    const column = bom - prefix.lastIndexOf("\n");
    fail("syntax", "Unexpected byte-order mark in CUE module source", {
      ...start,
      start: bom,
      end: bom + 1,
      line,
      column,
    });
  }

  const normalized = source.text.startsWith("\uFEFF") ? { ...source, text: " " + source.text.slice(1) } : source;
  return new ModuleHeader(normalized, budget).read(tags, moduleVersion, versionOnly);
}
