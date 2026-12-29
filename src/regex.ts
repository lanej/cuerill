import { fail, limits, present } from "./ast.js";
import type { Span } from "./ast.js";
import { compileRegexProgram } from "./re2-program.js";
import { nativeBranches, parseRegex, regexSource } from "./re2-syntax.js";

// ASCII metacharacters are parsed independently of JS's wider regexp grammar.
const escape = String.raw`\\(?:x\{[0-9A-Fa-f]{1,6}\}|[dDtnr.\-+*?()\[\]{}|^$\\])`;
const inClass = String.raw`(?:${escape}|[^\[\]\\\r\n])`;
const atom = String.raw`(?:\[(?:${inClass})+\]|${escape}|[^.[\]\\+*?(){}|^$\r\n])`;
const term = new RegExp(String.raw`(${atom})([+*?]|\{[0-9]{1,3}\})?`, "uy");
const domainNamePattern = String.raw`^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)*$`;

export interface RegexConstraint {
  readonly expression: RegexExpression;
  readonly negated?: true;
  /** Every match consumes the whole input and consists solely of ASCII. */
  readonly asciiOnly: boolean;
}

export function testRegex(constraint: RegexConstraint, text: string): boolean {
  return constraint.expression.test(text) !== (constraint.negated === true);
}

export interface RegexExpression {
  readonly source: string;
  readonly work?: number;
  readonly portable?: false;
  test(text: string): boolean;
}

export function regexWork(expression: RegexExpression, text: string): number {
  return (expression.work ?? 0) * (text.length + 1);
}

export function regexConstraintsWork(constraints: readonly RegexConstraint[] | undefined, text: string): number {
  if (!constraints) return 0;

  let work = 0;
  for (const { expression } of constraints) work += regexWork(expression, text);

  return work;
}

function asciiAtom(token: string): boolean {
  if (token.startsWith("[")) {
    return !token.startsWith("[^") && !token.includes("\\") && /^[ -~]+$/.test(token);
  }

  return token === "\\d" || /^[ -~]$/.test(token);
}

function compileNativeRegex(pattern: string): RegexConstraint | undefined {
  const start = pattern.startsWith("^");
  const end = /(?<!\\)(?:\\\\)*\$$/.test(pattern);
  const body = pattern.slice(start ? 1 : 0, end ? -1 : undefined);
  let asciiOnly = start && end;
  let jsPattern = pattern;
  if (pattern !== domainNamePattern) {
    let offset = 0;
    let variable = 0;
    let suffixWidth = 0;
    let count = 0;
    let repeated = false;
    let jsBody = "";
    while (offset < body.length) {
      term.lastIndex = offset;
      const match = term.exec(body);
      if (!match || /^\[\^?\]$/.test(present(match[1]))) return undefined;

      const token = present(match[1]);
      const suffix = match[2];
      asciiOnly &&= asciiAtom(token);
      offset = term.lastIndex;
      count++;
      // RE2 reads a multi-digit count beginning with zero as literal braces.
      if (suffix?.startsWith("{0") === true && suffix.length > 3) {
        jsBody += token + "\\{" + suffix.slice(1, -1) + "\\}";
        if (variable > 0) suffixWidth += 1 + suffix.length;
      } else {
        jsBody += match[0];
        if (suffix === undefined) {
          if (variable > 0) suffixWidth++;
        } else {
          repeated = true;
          if (!suffix.startsWith("{")) {
            variable++;
          } else if (variable > 0) {
            suffixWidth += Number(suffix.slice(1, -1));
          }
        }
      }
    }
    // An anchored variable term may retry its fixed suffix at each position.
    // Keep that suffix short so the existing native path has a small work bound.
    if (variable > 1 || suffixWidth > 16 || (!start && (end ? repeated : variable > 0 || count > 1))) {
      return undefined;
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
    return undefined;
  }
}

export function compileRegex(pattern: string, span: Span, charge: (units: number) => void = () => {}): RegexConstraint {
  if (pattern.length > 512) fail("limit", "CUE regex exceeds 512 code units", span);

  const fast = compileNativeRegex(pattern);
  if (fast) return fast;

  const syntax = parseRegex(pattern, span, charge);
  const source = regexSource(syntax);
  const program = compileRegexProgram(syntax, span, charge);
  if (nativeBranches(syntax) <= 1) {
    const expression = new RegExp(source, "u");

    return {
      expression: { source: expression.source, work: program.work, test: (text) => expression.test(text) },
      asciiOnly: false,
    };
  }

  const expression: RegexExpression = {
    source,
    work: program.work,
    portable: false,
    test(text) {
      if (regexWork(expression, text) > limits.work) fail("limit", "CUE regex work limit exceeded", span);

      return program.test(text);
    },
  };
  return { expression, asciiOnly: false };
}
