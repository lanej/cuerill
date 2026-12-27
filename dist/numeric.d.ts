import type { Span } from "./ast.js";
export declare function parseNumeric(text: string, span: Span): {
    value: number;
    decimal: boolean;
};
