import { CueBytes } from "./bytes.js";
import { fail, limits, present, wellFormed } from "./ast.js";
import type { Span } from "./ast.js";

interface QuotedString {
  readonly end: number;
  readonly value: string;
}

interface Escape extends QuotedString {
  readonly byte?: true;
}

const escapes = new Map([
  ["a", "\x07"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["/", "/"],
  ["\\", "\\"],
]);

function readEscape(source: string, index: number, span: Span, quote = '"'): Escape {
  const escaped = source[index];
  const simple = escaped === quote ? quote : escaped === undefined ? undefined : escapes.get(escaped);
  if (simple !== undefined) {
    return { end: index + 1, value: simple };
  }

  if (quote === "'" && escaped !== undefined && (escaped === "x" || /^[0-7]$/.test(escaped))) {
    const hexadecimal = escaped === "x";
    const end = index + 3;
    const digits = source.slice(index + (hexadecimal ? 1 : 0), end);
    const valid = hexadecimal ? /^[0-9a-fA-F]{2}$/.test(digits) : /^[0-3][0-7]{2}$/.test(digits);
    if (!valid) fail("syntax", "Invalid CUE byte escape", span);

    return { end, value: String.fromCharCode(Number.parseInt(digits, hexadecimal ? 16 : 8)), byte: true };
  }

  if (escaped === "u" || escaped === "U") {
    const end = index + (escaped === "u" ? 5 : 9);
    const hex = source.slice(index + 1, end);
    const point = Number.parseInt(hex, 16);
    if (end > source.length || !/^[0-9a-fA-F]+$/.test(hex) || point > 0x10ffff) {
      fail("syntax", "Invalid CUE Unicode escape", span);
    }

    return { end, value: String.fromCodePoint(point) };
  }

  if (escaped === "\r" || escaped === "\n") {
    fail("unsupported", "CUE string line continuations are unsupported", span);
  }

  return fail("syntax", "Invalid CUE string escape", span);
}

function unescape(body: string, marker: string, stripCR: boolean, span: Span): string {
  const literal = (text: string) => (stripCR ? text.replaceAll("\r", "") : text);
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
    if (code >= 0xd800 && code <= 0xdbff && value.length === 1 && start !== end) {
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

function unescapeBytes(body: string, marker: string, stripCR: boolean, span: Span): CueBytes {
  const parts: string[] = [];
  let text: string[] = [];
  let size = 0;
  const append = (binary: string) => {
    size += binary.length;
    if (size > limits.string) fail("limit", "CUE byte literal exceeds the byte limit", span);

    parts.push(binary);
  };
  const flush = () => {
    const value = text.join("");
    if (!wellFormed(value)) fail("syntax", "Unpaired surrogate in CUE byte literal", span);

    append(CueBytes.fromText(value).data);
    text = [];
  };
  const literal = (start: number, end?: number): string => {
    const value = body.slice(start, end);
    return stripCR ? value.replaceAll("\r", "") : value;
  };
  let cursor = 0;
  for (let index = body.indexOf(marker); index >= 0; index = body.indexOf(marker, cursor)) {
    text.push(literal(cursor, index));
    const escape = readEscape(body, index + marker.length, span, "'");
    if (escape.byte === true) {
      flush();
      append(escape.value);
    } else {
      text.push(escape.value);
    }
    cursor = escape.end;
  }
  text.push(literal(cursor));
  flush();

  return new CueBytes(parts.join(""));
}

function multilineBody(body: string, indent: string, span: Span): string {
  const lines = body.split("\n");

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (line === "") {
      continue;
    }

    if (!line.startsWith(indent)) {
      fail("syntax", "Multiline CUE string indentation must match its closing delimiter", span);
    }

    lines[index] = line.slice(indent.length).replaceAll("\r", "");
  }
  return lines.join("\n");
}

type ScannedString<T> =
  | QuotedString
  | { readonly end: number; readonly bytes: CueBytes }
  | { readonly end: number; readonly byteParts: readonly (CueBytes | T)[] }
  | { readonly end: number; readonly parts: readonly (string | T)[] };

type ScanInterpolation<T> = (marker: number, start: number) => { readonly end: number; readonly tokens: T };

/** Scan a CUE string or byte literal, including hash delimiters and multiline literals. */
export function scanString<T>(source: string, span: Span, interpolation: ScanInterpolation<T>): ScannedString<T> | undefined;
export function scanString<T>(
  source: string,
  span: Span,
  interpolation: ScanInterpolation<T>,
  mode: "lexical",
): { readonly end: number } | undefined;
export function scanString<T>(
  source: string,
  span: Span,
  interpolation: ScanInterpolation<T>,
  mode?: "lexical",
): ScannedString<T> | { readonly end: number } | undefined {
  let quote = span.start;
  while (source[quote] === "#") {
    quote++;
  }

  const delimiterQuote = source[quote];
  if (delimiterQuote !== '"' && delimiterQuote !== "'") return undefined;

  const hashes = source.slice(span.start, quote);
  const marker = "\\" + hashes;
  const triple = source.startsWith(delimiterQuote.repeat(3), quote);
  const singleQuoteContent = hashes !== "" && source.startsWith(hashes, quote + 3);
  const multiline = triple && !singleQuoteContent;
  const delimiter = delimiterQuote.repeat(multiline ? 3 : 1) + hashes;
  let start = quote + 1;
  if (multiline) {
    const newline = source.startsWith("\r\n", quote + 3) ? quote + 4 : quote + 3;
    if (source[newline] !== "\n") {
      fail("syntax", "Multiline CUE string opening delimiter must end with a newline", { ...span, end: quote + 3 });
    }

    start = newline + 1;
  }

  const fragments: string[] = [];
  const expressions: T[] = [];
  let fragmentStart = start;
  let lineStart = start;
  let indentation = true;
  for (let offset = start; offset < source.length; offset++) {
    const char = source[offset];
    if ((!multiline || indentation) && char === delimiterQuote && source.startsWith(delimiter, offset)) {
      const end = offset + delimiter.length;
      if (mode === "lexical") return { end };

      const location = { ...span, end };
      const bodyEnd = multiline ? Math.max(start, lineStart - 1) : offset;
      fragments.push(source.slice(fragmentStart, bodyEnd));
      if (fragments.some((part) => !wellFormed(part) || part.includes("\0") || part.includes("\ufeff"))) {
        fail("syntax", "Invalid Unicode character in CUE string", location);
      }

      // Dedent the literal as a whole, ignoring line breaks inside embedded expressions.
      const raw = fragments.join("\0");
      const body = multiline ? multilineBody(raw, source.slice(lineStart, offset), location) : raw;
      const complexTail = (text: string) => hashes !== "" || /["\\\ufffd]/.test(text);
      if (delimiterQuote === "'") {
        const decode = (text: string, beforeExpression = false) =>
          unescapeBytes(text, marker, beforeExpression || hashes !== "" || /['\\\ufffd]/.test(text), location);
        if (expressions.length === 0) return { end, bytes: decode(body) };

        const byteParts: (CueBytes | T)[] = [];
        for (const [index, part] of body.split("\0").entries()) {
          if (index > 0) byteParts.push(present(expressions[index - 1]));

          byteParts.push(decode(part, index < expressions.length));
        }

        return { end, byteParts };
      }

      if (expressions.length === 0) {
        return { end, value: unescape(body, marker, complexTail(body), location) };
      }

      const parts: (string | T)[] = [];
      for (const [index, part] of body.split("\0").entries()) {
        if (index > 0) {
          parts.push(present(expressions[index - 1]));
        }

        // The marker forces CUE to decode the preceding fragment even when its text is plain.
        parts.push(unescape(part, marker, index < expressions.length || complexTail(part), location));
      }

      return { end, parts };
    }

    if (char === "\n") {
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
      if (source[index] === "(") {
        const expression = interpolation(offset, index + 1);
        if (mode !== "lexical") {
          fragments.push(source.slice(fragmentStart, offset));
          expressions.push(expression.tokens);
        }

        fragmentStart = expression.end;
        offset = expression.end - 1;
      } else if (mode === "lexical") {
        offset = source[index] === "\n" ? index - 1 : index;
      } else {
        offset = readEscape(source, index, { ...span, end: Math.min(index + 1, source.length) }, delimiterQuote).end - 1;
      }
    }
  }

  return fail("syntax", "Unterminated CUE string", { ...span, end: start });
}
