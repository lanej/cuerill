import { fail, present } from "./ast.js";
import type { Span } from "./ast.js";

// ASCII metacharacters are parsed independently of JS's wider regexp grammar.
const escape = String.raw`\\(?:x\{[0-9A-Fa-f]{1,6}\}|[dDtnr.\-+*?()\[\]{}|^$\\])`;
const inClass = String.raw`(?:${escape}|[^\[\]\\\r\n])`;
const atom = String.raw`(?:\[(?:${inClass})+\]|${escape}|[^.[\]\\+*?(){}|^$\r\n])`;
const term = new RegExp(String.raw`(${atom})([+*?]|\{[0-9]{1,3}\})?`, "uy");
const domainNamePattern = String.raw`^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*$`;

export function compileRegex(pattern: string, span: Span): RegExp {
  const anchored = pattern.startsWith("^") && pattern.endsWith("$");
  const body = anchored ? pattern.slice(1, -1) : pattern;
  if (pattern.length > 512) {
    fail("limit", "CUE regex exceeds 512 code units", span);
  }

  if (pattern !== domainNamePattern) {
    let offset = 0;
    let variable = 0;
    let count = 0;
    while (offset < body.length) {
      term.lastIndex = offset;
      const match = term.exec(body);
      if (!match || /^\[\^?\]$/.test(present(match[1]))) {
        fail("unsupported", "Unsupported RE2 expression", span);
      }

      offset = term.lastIndex;
      count++;
      if (match[2] !== undefined && !match[2].startsWith("{")) {
        variable++;
      }
    }
    if (variable > 1 || (!anchored && (variable > 0 || count > 1))) {
      fail("unsupported", "Regular expression is outside the bounded RE2 subset", span);
    }
  }

  try {
    // Go's $ matches only the end of text, unlike JavaScript's $.
    const translated = pattern.replace(
      /\\(x\{([0-9A-Fa-f]+)\}|.)/gu,
      (raw: string, _escape: string, cp: string | undefined) => (cp !== undefined ? "\\u{" + cp + "}" : raw),
    );
    return new RegExp(anchored ? translated.slice(0, -1) + "(?![\\s\\S])" : translated, "u");
  } catch {
    fail("unsupported", "Invalid or unsupported RE2 expression", span);
  }
}
