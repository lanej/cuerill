export interface Span {
    readonly file: string;
    /** UTF-16 offsets, zero based and end exclusive. */
    readonly start: number;
    readonly end: number;
    /** One-based start coordinates. */
    readonly line: number;
    readonly column: number;
}
export type Scalar = string | number | boolean | null;
export type Primitive = "string" | "number" | "int" | "float" | "bool" | "_";
export type Bound = "<" | "<=" | ">" | ">=";
export type Presence = "regular" | "required" | "optional";
interface Located {
    readonly span: Span;
}
export interface FieldSelector extends Located {
    readonly name: string;
}
export type Expr = Located & ({
    readonly kind: "literal";
    readonly value: Scalar;
    readonly decimal?: true;
} | {
    readonly kind: "primitive";
    readonly type: Primitive;
} | {
    readonly kind: "reference";
    readonly name: string;
    readonly selectors?: readonly FieldSelector[];
} | {
    readonly kind: "bound";
    readonly op: Bound;
    readonly value: number;
} | {
    readonly kind: "regex";
    readonly pattern: string;
} | {
    readonly kind: "and" | "or";
    readonly values: readonly Expr[];
} | {
    readonly kind: "default";
    readonly value: Expr;
} | {
    readonly kind: "close";
    readonly value: Expr;
} | {
    readonly kind: "struct";
    readonly declarations: readonly Declaration[];
} | {
    readonly kind: "list";
    readonly prefix: readonly Expr[];
    readonly rest: Expr | undefined;
});
export type Declaration = Located & ({
    readonly kind: "field";
    readonly name: string;
    readonly presence: Presence;
    readonly quoted: boolean;
    readonly value: Expr;
} | {
    readonly kind: "definition";
    readonly name: string;
    readonly value: Expr;
} | {
    readonly kind: "embedding";
    readonly name: string;
    readonly value: Expr;
} | {
    readonly kind: "pattern";
    readonly value: Expr;
});
export interface CueFile extends Located {
    readonly packageName: string | undefined;
    readonly declarations: readonly Declaration[];
}
export type Path = readonly (string | number)[];
export type ErrorCode = "syntax" | "unsupported" | "reference" | "cycle" | "limit" | "conflict" | "incomplete" | "required" | "field" | "type";
export interface Diagnostic {
    readonly code: ErrorCode;
    readonly message: string;
    readonly path: Path;
    readonly sources: readonly Span[];
}
export declare class CueError extends Error {
    readonly diagnostic: Diagnostic;
    constructor(diagnostic: Diagnostic);
}
export declare function fail(code: ErrorCode, message: string, source: Span): never;
export declare const limits: {
    readonly files: 64;
    readonly source: 1000000;
    readonly tokens: 100000;
    readonly depth: 96;
    readonly alternatives: 128;
    readonly work: 250000;
    readonly string: 1000000;
};
export declare function wellFormed(value: string): boolean;
/** Read an element guaranteed by the internal model. */
export declare function present<T>(value: T | undefined): T;
export {};
