import type { Span } from "./ast.js";
import type { Choice } from "./value.js";
export interface TypeOptions {
    /** Add optional never properties to closed variants that forbid a known union key. */
    readonly normalizeUnions?: boolean;
}
interface TypeSelection {
    readonly name: string;
    readonly span: Span;
    readonly prepare: () => Choice;
}
export interface TypeOutput {
    readonly declaration: string;
    readonly runtimeOnly: readonly string[];
}
export declare function generate(selections: readonly TypeSelection[], options?: TypeOptions): TypeOutput;
export {};
