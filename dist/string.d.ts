import type { Span } from "./ast.js";
interface QuotedString {
    readonly end: number;
    readonly value: string;
}
/** Scan a double-quoted CUE string, including hash delimiters and multiline strings. */
export declare function scanString(source: string, span: Span): QuotedString | undefined;
export {};
