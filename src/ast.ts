import type { CueBytes } from "./bytes.js";
import type { CueNumber } from "./numeric.js";

export interface Span {
  readonly file: string;
  /** UTF-16 offsets, zero based and end exclusive. */
  readonly start: number;
  readonly end: number;
  /** One-based start coordinates. */
  readonly line: number;
  readonly column: number;
}

export type Scalar = string | CueBytes | CueNumber | boolean | null;
export type Primitive = "string" | "number" | "int" | "float" | "bool" | "_";
export type ArithmeticOperator = "+" | "-" | "*" | "/";
export type BuiltinName = "len" | "and" | "or";
export type IntegerOperator = "div" | "mod" | "quo" | "rem";
export type RegexOperator = "=~" | "!~";
export type Bound = "<" | "<=" | ">" | ">=";
export type ComparisonOperator = Bound | "==" | "!=" | RegexOperator;
export type Presence = "regular" | "required" | "optional";

interface Located {
  readonly span: Span;
}

export interface FieldSelector extends Located {
  readonly name: string;
  readonly definition?: true;
}

export interface IndexSelector extends Located {
  readonly index: Expr;
}

export interface SliceSelector extends Located {
  readonly kind: "slice";
  readonly start: Expr | undefined;
  readonly end: Expr | undefined;
}

export type Selector = FieldSelector | IndexSelector | SliceSelector;

export interface ArithmeticTerm extends Located {
  readonly op: ArithmeticOperator;
  readonly value: Expr;
}

export interface ComparisonTerm extends Located {
  readonly op: ComparisonOperator;
  readonly value: Expr;
}

export type ComprehensionClause = Located &
  (
    | { readonly kind: "for"; readonly key: string | undefined; readonly name: string; readonly source: Expr }
    | { readonly kind: "if"; readonly condition: Expr }
    | { readonly kind: "let"; readonly name: string; readonly value: Expr }
  );

export interface Comprehension extends Located {
  readonly kind: "comprehension";
  readonly clauses: readonly ComprehensionClause[];
  readonly body: Expr;
}

export type ListComprehension = Comprehension;
export type ListItem = Expr | ListComprehension;

export type Expr = Located &
  (
    | { readonly kind: "literal"; readonly value: Scalar; readonly decimal?: true; readonly numberText?: string }
    | { readonly kind: "interpolation"; readonly parts: readonly (string | Expr)[] }
    | { readonly kind: "byteInterpolation"; readonly parts: readonly (CueBytes | Expr)[] }
    | { readonly kind: "primitive"; readonly type: Primitive }
    | { readonly kind: "bottom" }
    | { readonly kind: "reference"; readonly name: string; readonly selectors?: readonly Selector[] }
    | { readonly kind: "selection"; readonly value: Expr; readonly selectors: readonly Selector[] }
    | { readonly kind: "bound"; readonly op: Bound; readonly value: CueNumber | Expr }
    | { readonly kind: "comparison"; readonly first: Expr; readonly terms: readonly ComparisonTerm[] }
    | { readonly kind: "arithmetic"; readonly first: Expr; readonly terms: readonly ArithmeticTerm[] }
    | {
        readonly kind: "integerArithmetic";
        readonly op: IntegerOperator;
        readonly left: Expr;
        readonly right: Expr;
      }
    | { readonly kind: "not"; readonly value: Expr }
    | { readonly kind: "logicalAnd" | "logicalOr"; readonly values: readonly Expr[] }
    | { readonly kind: "sign"; readonly op: "+" | "-"; readonly value: Expr }
    | { readonly kind: "regex"; readonly pattern: string | Expr; readonly negated?: true }
    | { readonly kind: "and" | "or" | "embeddingGroup"; readonly values: readonly Expr[] }
    | { readonly kind: "default"; readonly value: Expr }
    | { readonly kind: "close"; readonly value: Expr }
    | { readonly kind: "call"; readonly callee: Expr; readonly arguments: readonly Expr[] }
    | {
        readonly kind: "builtin";
        readonly name: BuiltinName;
        readonly arguments: readonly Expr[];
        readonly predeclared?: true;
      }
    | { readonly kind: "struct"; readonly declarations: readonly Declaration[] }
    | { readonly kind: "list"; readonly prefix: readonly Expr[]; readonly rest: Expr | undefined }
    | { readonly kind: "comprehensionList"; readonly prefix: readonly ListItem[]; readonly rest: Expr | undefined }
  );

export type LabelPattern = Located &
  (
    | { readonly kind: "all" | "none" }
    | { readonly kind: "literal" | "regex"; readonly text: string }
    | { readonly kind: "not"; readonly value: LabelPattern }
    | { readonly kind: "and" | "or"; readonly values: readonly LabelPattern[] }
  );

export type Declaration = Located &
  (
    | Comprehension
    | { readonly kind: "ellipsis" }
    | { readonly kind: "let"; readonly name: string; readonly value: Expr }
    | {
        readonly kind: "field";
        readonly name: string;
        readonly presence: Presence;
        readonly quoted: boolean;
        readonly value: Expr;
      }
    | { readonly kind: "dynamicField"; readonly label: Expr; readonly presence: Presence; readonly value: Expr }
    | {
        readonly kind: "definition";
        readonly name: string;
        readonly value: Expr;
        readonly hiddenField?: true;
        readonly hiddenPresence?: Exclude<Presence, "regular">;
      }
    | { readonly kind: "embedding"; readonly name: string; readonly value: Expr }
    | { readonly kind: "fileEmbedding"; readonly value: Expr }
    | { readonly kind: "structEmbedding"; readonly value: Expr }
    | {
        readonly kind: "pattern";
        readonly label: LabelPattern;
        readonly binding?: { readonly name: string; readonly span: Span };
        readonly value: Expr;
      }
  );

export interface ImportDeclaration extends Located {
  readonly path: string;
  readonly alias?: string;
}

export interface CueFile extends Located {
  readonly languageVersion?: { readonly version: string; readonly span: Span };
  readonly packageName: string | undefined;
  readonly imports: readonly ImportDeclaration[];
  readonly declarations: readonly Declaration[];
  readonly hasLetDeclarations?: true;
}

export type Path = readonly (string | number)[];
export type ErrorCode =
  | "syntax"
  | "unsupported"
  | "reference"
  | "cycle"
  | "limit"
  | "conflict"
  | "incomplete"
  | "required"
  | "field"
  | "type";

export interface Diagnostic {
  readonly code: ErrorCode;
  readonly message: string;
  readonly path: Path;
  readonly sources: readonly Span[];
}

export class CueError extends Error {
  constructor(readonly diagnostic: Diagnostic) {
    const span = diagnostic.sources[0];
    super(
      span
        ? `${span.file}:${span.line.toString()}:${span.column.toString()}: ${diagnostic.message}`
        : diagnostic.message,
    );
    this.name = "CueError";
  }
}

export function fail(code: ErrorCode, message: string, source: Span): never {
  throw new CueError({ code, message, sources: [source], path: [] });
}

export const limits = {
  files: 64,
  source: 1_000_000,
  tokens: 100_000,
  depth: 96,
  alternatives: 128,
  work: 250_000,
  string: 1_000_000,
} as const;

const hasNativeWellFormed = typeof String.prototype.isWellFormed === "function";

export function wellFormed(value: string): boolean {
  if (hasNativeWellFormed) {
    return value.isWellFormed();
  }

  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdfff) {
      const next = value.charCodeAt(++index);
      if (unit >= 0xdc00 || !(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
    }
  }
  return true;
}

/** Read an element guaranteed by the internal model. */
export function present<T>(value: T | undefined): T {
  if (value === undefined) {
    throw Error("Invalid internal CUE model");
  }

  return value;
}
