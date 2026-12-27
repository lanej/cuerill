import type { Span } from "./ast.js";
export interface RegexConstraint {
    readonly expression: RegExp;
    /** Every match consumes the whole input and consists solely of ASCII. */
    readonly asciiOnly: boolean;
}
export declare function compileRegex(pattern: string, span: Span): RegexConstraint;
