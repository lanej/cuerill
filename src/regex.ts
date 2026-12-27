import { fail, present } from "./ast.js";
import type { Span } from "./ast.js";

// ASCII metacharacters are parsed independently of JS's wider regexp grammar.
const escape = String.raw`\\(?:x\{[0-9A-Fa-f]{1,6}\}|[dDtnr.\-+*?()\[\]{}|^$\\])`;
const inClass = String.raw`(?:${escape}|[^\[\]\\\r\n])`;
const atom = String.raw`(?:\[(?:${inClass})+\]|${escape}|[^.[\]\\+*?(){}|^$\r\n])`;
const term = new RegExp(String.raw`(${atom})([+*?]|\{[0-9]{1,3}\})?`, "uy");
const domainNamePattern = String.raw`^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*$`;

export interface RegexConstraint {
  readonly expression: RegExp;
  /** Every match consumes the whole input and consists solely of ASCII. */
  readonly asciiOnly: boolean;
}

function asciiAtom(token: string): boolean {
  if (token.startsWith("[")) {
    return !token.startsWith("[^") && !token.includes("\\") && /^[ -~]+$/.test(token);
  }

  return token === "\\d" || /^[ -~]$/.test(token);
}

export function compileRegex(pattern: string, span: Span): RegexConstraint {
  const start = pattern.startsWith("^");
  const end = /(?<!\\)(?:\\\\)*\$$/.test(pattern);
  const body = pattern.slice(start ? 1 : 0, end ? -1 : undefined);
  let asciiOnly = start && end;
  let jsPattern = pattern;
  if (pattern.length > 512) {
    fail("limit", "CUE regex exceeds 512 code units", span);
  }

  if (pattern !== domainNamePattern) {
    let offset = 0;
    let variable = 0;
    let count = 0;
    let repeated = false;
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
      // RE2 reads a multi-digit count beginning with zero as literal braces.
      if (suffix?.startsWith("{0") === true && suffix.length > 3) {
        jsBody += token + "\\{" + suffix.slice(1, -1) + "\\}";
      } else {
        jsBody += match[0];
        if (suffix !== undefined) {
          repeated = true;
          if (!suffix.startsWith("{")) {
            variable++;
          }
        }
      }
    }
    if (variable > 1 || (!start && (end ? repeated : variable > 0 || count > 1))) {
      fail("unsupported", "Regular expression is outside the bounded RE2 subset", span);
    }

    jsPattern = (start ? "^" : "") + jsBody + (end ? "$" : "");
  }

  try {
    // With multiline mode disabled, RE2 and JavaScript anchor $ to the end of input.
    const translated = jsPattern.replace(
      /\\(x\{([0-9A-Fa-f]+)\}|.)/gu,
      (raw: string, _escape: string, cp: string | undefined) => (cp !== undefined ? "\\u{" + cp + "}" : raw),
    );
    return { expression: new RegExp(translated, "u"), asciiOnly };
  } catch {
    fail("unsupported", "Invalid or unsupported RE2 expression", span);
  }
}
