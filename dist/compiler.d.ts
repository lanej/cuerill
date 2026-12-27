import type { Diagnostic } from "./ast.js";
import type { Choice } from "./value.js";
export interface Validator {
    /** Boolean shape check of a JSON-compatible data tree. */
    readonly check: (input: unknown) => boolean;
    /** Returns the first failure with an input path and CUE source spans. */
    readonly validate: (input: unknown) => {
        readonly ok: true;
    } | {
        readonly ok: false;
        readonly error: Diagnostic;
    };
}
export declare function compile(value: Choice): Validator;
