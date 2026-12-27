import { fail, wellFormed } from "./ast.js";
import type { Span } from "./ast.js";

interface QuotedString {
  readonly end: number;
  readonly value: string;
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
  ['"', '"'],
]);

function readEscape(source: string, index: number, span: Span): QuotedString {
  const escaped = source[index];
  const simple = escaped === undefined ? undefined : escapes.get(escaped);
  if (simple !== undefined) {
    return { end: index + 1, value: simple };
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

  if (escaped === "(") {
    fail("unsupported", "CUE string interpolation is unsupported", span);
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

function multilineBody(source: string, start: number, lineStart: number, end: number, span: Span): string {
  const indent = source.slice(lineStart, end);
  const lines = source.slice(start, Math.max(start, lineStart - 1)).split("\n");
  if (lineStart === start) {
    return "";
  }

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

/** Scan a double-quoted CUE string, including hash delimiters and multiline strings. */
export function scanString(source: string, span: Span): QuotedString | undefined {
  let quote = span.start;
  while (source[quote] === "#") {
    quote++;
  }

  if (source[quote] !== '"') {
    return undefined;
  }

  const hashes = source.slice(span.start, quote);
  const marker = "\\" + hashes;
  const triple = source.startsWith('"""', quote);
  const singleQuoteContent = hashes !== "" && source.startsWith(hashes, quote + 3);
  const multiline = triple && !singleQuoteContent;
  const delimiter = (multiline ? '"""' : '"') + hashes;
  let start = quote + 1;
  if (multiline) {
    const newline = source.startsWith("\r\n", quote + 3) ? quote + 4 : quote + 3;
    if (source[newline] !== "\n") {
      fail("syntax", "Multiline CUE string opening delimiter must end with a newline", { ...span, end: quote + 3 });
    }

    start = newline + 1;
  }

  let lineStart = start;
  let indentation = true;
  for (let offset = start; offset < source.length; offset++) {
    const char = source[offset];
    if ((!multiline || indentation) && char === '"' && source.startsWith(delimiter, offset)) {
      const end = offset + delimiter.length;
      const location = { ...span, end };
      const body = multiline ? multilineBody(source, start, lineStart, offset, location) : source.slice(start, offset);
      if (!wellFormed(body) || body.includes("\0") || body.includes("\ufeff")) {
        fail("syntax", "Invalid Unicode character in CUE string", location);
      }

      return { end, value: unescape(body, marker, hashes !== "" || body.includes("\\"), location) };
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
      offset = readEscape(source, index, { ...span, end: Math.min(index + 1, source.length) }).end - 1;
    }
  }

  return fail("syntax", "Unterminated CUE string", { ...span, end: start });
}
