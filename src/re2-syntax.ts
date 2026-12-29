import { CueError, fail, present } from "./ast.js";
import type { Span } from "./ast.js";

import { addCaseFold, unicodeProperty } from "./re2-unicode.js";
import type { Range } from "./re2-unicode.js";

export class RegexCompileError extends CueError {}

export type Anchor = "start" | "end" | "lineStart" | "lineEnd" | "word" | "notWord";

export type RegexNode =
  | { readonly kind: "rune"; readonly ranges: readonly Range[] }
  | { readonly kind: "anchor"; readonly anchor: Anchor }
  | { readonly kind: "sequence" | "alternation"; readonly nodes: readonly RegexNode[] }
  | { readonly kind: "repeat"; readonly node: RegexNode; readonly minimum: number; readonly maximum: number };

const maxRune = 0x10ffff;
const digit: Range = [48, 57];
const upper: Range = [65, 90];
const lower: Range = [97, 122];
const underscore: Range = [95, 95];
const perl = new Map<string, readonly Range[]>([
  ["d", [digit]],
  [
    "s",
    [
      [9, 10],
      [12, 13],
      [32, 32],
    ],
  ],
  ["w", [digit, upper, underscore, lower]],
]);
const posix = new Map<string, readonly Range[]>([
  ["alnum", [digit, upper, lower]],
  ["alpha", [upper, lower]],
  ["ascii", [[0, 127]]],
  [
    "blank",
    [
      [9, 9],
      [32, 32],
    ],
  ],
  [
    "cntrl",
    [
      [0, 31],
      [127, 127],
    ],
  ],
  ["digit", [digit]],
  ["graph", [[33, 126]]],
  ["lower", [lower]],
  ["print", [[32, 126]]],
  [
    "punct",
    [
      [33, 47],
      [58, 64],
      [91, 96],
      [123, 126],
    ],
  ],
  [
    "space",
    [
      [9, 13],
      [32, 32],
    ],
  ],
  ["upper", [upper]],
  ["word", [digit, upper, underscore, lower]],
  ["xdigit", [digit, [65, 70], [97, 102]]],
]);
const control = new Map<string, number>([
  ["a", 7],
  ["f", 12],
  ["n", 10],
  ["r", 13],
  ["t", 9],
  ["v", 11],
]);
const anchors = new Map<string, Anchor>([
  ["A", "start"],
  ["z", "end"],
  ["b", "word"],
  ["B", "notWord"],
]);
const count = /\{(0|[1-9][0-9]*)(?:(,)(0|[1-9][0-9]*)?)?\}/y;

function merge(ranges: Range[]): Range[] {
  ranges.sort(([a], [b]) => a - b);
  const result: Range[] = [];
  for (const range of ranges) {
    const last = result.at(-1);
    if (last && range[0] <= last[1] + 1) {
      result[result.length - 1] = [last[0], Math.max(last[1], range[1])];
    } else {
      result.push(range);
    }
  }
  return result;
}

function complement(ranges: readonly Range[]): Range[] {
  const result: Range[] = [];
  let start = 0;
  for (const [low, high] of ranges) {
    if (start < low) result.push([start, low - 1]);

    start = high + 1;
  }
  if (start <= maxRune) result.push([start, maxRune]);

  return result;
}

function repeatSize(node: RegexNode): number {
  if (node.kind === "repeat") {
    const copies = Number.isFinite(node.maximum) ? node.maximum : node.minimum;
    return copies === 0 ? 1 : Math.max(1, copies) * repeatSize(node.node);
  }

  if (node.kind === "sequence" || node.kind === "alternation") {
    return node.nodes.reduce((largest, child) => Math.max(largest, repeatSize(child)), 1);
  }

  return 1;
}

class Parser {
  private offset = 0;
  private multiline = false;
  private dotAll = false;
  private folded = false;

  constructor(
    private readonly pattern: string,
    private readonly span: Span,
    private readonly charge: (units: number) => void,
  ) {}

  parse(): RegexNode {
    const result = this.alternation(0);
    if (this.offset < this.pattern.length) this.invalid();

    return result;
  }

  private invalid(): never {
    throw new RegexCompileError({
      code: "unsupported",
      message: "Invalid or unsupported RE2 expression",
      sources: [this.span],
      path: [],
    });
  }

  private current(): string | undefined {
    return this.pattern[this.offset];
  }

  private rune(): number {
    const rune = this.pattern.codePointAt(this.offset);
    if (rune === undefined) this.invalid();

    this.offset += rune <= 0xffff ? 1 : 2;
    return rune;
  }

  private take(token: string): boolean {
    if (!this.pattern.startsWith(token, this.offset)) return false;

    this.offset += token.length;
    return true;
  }

  private alternation(depth: number): RegexNode {
    if (depth > 64) fail("limit", "CUE regex nesting exceeds 64 groups", this.span);

    const alternatives = [this.sequence(depth)];
    while (this.take("|")) alternatives.push(this.sequence(depth));

    return alternatives.length === 1 ? present(alternatives[0]) : { kind: "alternation", nodes: alternatives };
  }

  private sequence(depth: number): RegexNode {
    const nodes: RegexNode[] = [];
    while (this.current() !== undefined && this.current() !== "|" && this.current() !== ")") {
      const bounds = this.repetition();
      if (bounds === undefined) {
        const atom = this.atom(depth);
        if (atom !== undefined) nodes.push(atom);
      } else {
        const atom = nodes.pop();
        if (atom === undefined) this.invalid();

        const [minimum, maximum] = bounds;
        if (Number.isFinite(maximum) && maximum < minimum) this.invalid();

        const copies = Number.isFinite(maximum) ? maximum : minimum;
        if (copies >= 2 && copies * repeatSize(atom) > 1000) this.invalid();

        // Greedy and lazy forms recognize the same language.
        this.take("?");
        if (this.repetition() !== undefined) this.invalid();

        nodes.push({ kind: "repeat", node: atom, minimum, maximum });
      }
    }

    return nodes.length === 1 ? present(nodes[0]) : { kind: "sequence", nodes };
  }

  private repetition(): readonly [number, number] | undefined {
    if (this.take("*")) return [0, Infinity];

    if (this.take("+")) return [1, Infinity];

    if (this.take("?")) return [0, 1];

    if (this.current() !== "{") return undefined;

    count.lastIndex = this.offset;
    const match = count.exec(this.pattern);
    // Leading zeroes and malformed count syntax are literal braces in Go RE2.
    if (!match) return undefined;

    this.offset = count.lastIndex;
    const minimum = Number(match[1]);
    let maximum = minimum;
    if (match[2] !== undefined) maximum = match[3] === undefined ? Infinity : Number(match[3]);

    if (minimum > 1000 || (match[3] !== undefined && maximum > 1000)) this.invalid();

    return [minimum, maximum];
  }

  private group(depth: number): RegexNode | undefined {
    const { multiline, dotAll, folded } = this;
    if (this.take("?") && !this.take(":")) {
      let enabled = true;
      let cleared = false;
      for (;;) {
        if (this.take("m")) {
          this.multiline = enabled;
        } else if (this.take("s")) {
          this.dotAll = enabled;
        } else if (this.take("i")) {
          this.folded = enabled;
        } else if (this.take("U")) {
          // Greediness changes capture selection, never boolean matching.
        } else if (enabled && this.take("-")) {
          enabled = false;
          continue;
        } else {
          break;
        }
        cleared ||= !enabled;
      }

      if (!enabled && !cleared) this.invalid();
      if (this.take(")")) return undefined;
      if (!this.take(":")) this.invalid();
    }

    const node = this.alternation(depth + 1);
    if (!this.take(")")) this.invalid();

    this.multiline = multiline;
    this.dotAll = dotAll;
    this.folded = folded;
    return node;
  }

  private atom(depth: number): RegexNode | undefined {
    if (this.take("(")) return this.group(depth);

    if (this.take("[")) return { kind: "rune", ranges: this.characterClass() };

    if (this.take(".")) {
      return {
        kind: "rune",
        ranges: this.dotAll ? [[0, maxRune]] : [[0, 9], [11, maxRune]],
      };
    }

    if (this.take("^")) return { kind: "anchor", anchor: this.multiline ? "lineStart" : "start" };

    if (this.take("$")) return { kind: "anchor", anchor: this.multiline ? "lineEnd" : "end" };

    if (this.take("\\")) {
      const anchor = anchors.get(this.current() ?? "");
      if (anchor !== undefined) {
        this.offset++;
        return { kind: "anchor", anchor };
      }

      const ranges = this.escapedClass();
      return ranges === undefined ? this.literalRune(this.escape()) : { kind: "rune", ranges };
    }

    return this.literalRune(this.rune());
  }

  private literalRune(rune: number): RegexNode {
    return { kind: "rune", ranges: this.withCaseFold([[rune, rune]]) };
  }

  private withCaseFold(ranges: readonly Range[]): readonly Range[] {
    if (!this.folded) return ranges;

    const expanded = [...ranges];
    for (const [low, high] of ranges) addCaseFold(expanded, low, high, this.charge);

    return merge(expanded);
  }

  private escapedClass(): readonly Range[] | undefined {
    const property = this.current();
    if (property === "p" || property === "P") {
      this.offset++;
      let name: string;
      if (this.take("{")) {
        const end = this.pattern.indexOf("}", this.offset);
        if (end === -1) this.invalid();

        name = this.pattern.slice(this.offset, end);
        this.offset = end + 1;
      } else {
        name = String.fromCodePoint(this.rune());
      }

      const inverted = name.startsWith("^");
      const ranges = unicodeProperty(inverted ? name.slice(1) : name, this.folded, this.charge);
      if (ranges === undefined) this.invalid();

      return (property === "P") !== inverted ? complement(ranges) : ranges;
    }

    return this.perlClass();
  }

  private perlClass(): readonly Range[] | undefined {
    const token = this.current() ?? "";
    const ranges = perl.get(token.toLowerCase());
    if (!ranges || token.length !== 1) return undefined;

    this.offset++;
    const folded = this.withCaseFold(ranges);
    return token === token.toLowerCase() ? folded : complement(folded);
  }

  private classRune(): number {
    return this.take("\\") ? this.escape() : this.rune();
  }

  private characterClass(): readonly Range[] {
    const negated = this.take("^");
    const ranges: Range[] = [];
    do {
      if (this.pattern.startsWith("[:", this.offset)) {
        const end = this.pattern.indexOf(":]", this.offset + 2);
        if (end !== -1) {
          this.offset += 2;
          const inverse = this.take("^");
          const named = posix.get(this.pattern.slice(this.offset, end));
          if (!named) this.invalid();

          const folded = this.withCaseFold(named);
          ranges.push(...(inverse ? complement(folded) : folded));
          this.offset = end + 2;
          continue;
        }
      }

      if (this.current() === "\\") {
        this.offset++;
        const named = this.escapedClass();
        if (named) {
          ranges.push(...named);
          continue;
        }

        this.offset--;
      }

      const low = this.classRune();
      let high = low;
      if (this.current() === "-" && this.pattern[this.offset + 1] !== "]") {
        this.offset++;
        high = this.classRune();
        if (high < low) this.invalid();
      }

      ranges.push(...this.withCaseFold([[low, high]]));
    } while (!this.take("]"));

    this.charge(ranges.length * (1 + Math.ceil(Math.log2(1 + ranges.length))));
    const merged = merge(ranges);
    return negated ? complement(merged) : merged;
  }

  private escape(): number {
    const rune = this.rune();
    const token = String.fromCodePoint(rune);
    if (token === "x") {
      const braced = this.take("{");
      const end = braced ? this.pattern.indexOf("}", this.offset) : this.offset + 2;
      const digits = this.pattern.slice(this.offset, end);
      if (end < 0 || (!braced && digits.length !== 2) || !/^[0-9a-fA-F]+$/.test(digits)) this.invalid();

      const code = Number.parseInt(digits, 16);
      if (code > maxRune) this.invalid();

      this.offset = end + Number(braced);
      return code;
    }

    const octal = (value: string): boolean => /^[0-7]$/.test(value);
    if (octal(token)) {
      let text = token;
      while (text.length < 3 && octal(this.current() ?? "")) {
        text += String.fromCodePoint(this.rune());
      }
      if (text.length === 1 && text !== "0") this.invalid();

      return Number.parseInt(text, 8);
    }

    const escaped = control.get(token);
    if (escaped !== undefined) return escaped;

    if (rune < 128 && !/^[a-zA-Z0-9]$/.test(token)) return rune;

    return this.invalid();
  }
}

export function parseRegex(pattern: string, span: Span, charge: (units: number) => void): RegexNode {
  return new Parser(pattern, span, charge).parse();
}

const anchorSource: Record<Anchor, string> = {
  start: "^",
  end: "(?![\\s\\S])",
  lineStart: "(?:^|(?<=\\n))",
  lineEnd: "(?=\\n|(?![\\s\\S]))",
  word: "\\b",
  notWord: "\\B",
};

function codePoint(rune: number): string {
  return "\\u{" + rune.toString(16) + "}";
}

export function regexSource(node: RegexNode): string {
  switch (node.kind) {
    case "rune": {
      const first = node.ranges[0];
      if (node.ranges.length === 1 && first !== undefined && first[0] === first[1]) return codePoint(first[0]);

      return (
        "[" +
        node.ranges
          .map(([low, high]) => (low === high ? codePoint(low) : codePoint(low) + "-" + codePoint(high)))
          .join("") +
        "]"
      );
    }
    case "anchor":
      return anchorSource[node.anchor];
    case "sequence":
      return node.nodes.map(regexSource).join("");
    case "alternation":
      return "(?:" + node.nodes.map(regexSource).join("|") + ")";
    case "repeat": {
      const { minimum, maximum } = node;
      let suffix = "{" + String(minimum) + "}";
      if (minimum !== maximum) {
        const upper = Number.isFinite(maximum) ? String(maximum) : "";
        suffix = "{" + String(minimum) + "," + upper + "}";
      }

      return "(?:" + regexSource(node.node) + ")" + suffix;
    }
  }
}

/** Limit fallback to a single branching choice along each native execution path. */
export function nativeBranches(node: RegexNode): number {
  switch (node.kind) {
    case "rune":
    case "anchor":
      return 0;
    case "sequence":
      return node.nodes.reduce((count, child) => count + nativeBranches(child), 0);
    case "alternation":
      return 1 + node.nodes.reduce((largest, child) => Math.max(largest, nativeBranches(child)), 0);
    case "repeat":
      return node.minimum === node.maximum ? node.minimum * nativeBranches(node.node) : Infinity;
  }
}
