import type { TypeOptions } from "./types.js";
export { CueError } from "./ast.js";
export type { CueFile, Declaration, Diagnostic, Expr, FieldSelector, Path, Span } from "./ast.js";
export type { Validator } from "./compiler.js";
export type { Evaluation, Json } from "./evaluate.js";
export { parse } from "./parser.js";
export type { TypeOptions, TypeOutput } from "./types.js";
export interface Source {
    readonly file: string;
    readonly text: string;
}
/** Parse and analyze one CUE file or a group of files in the same package.
 * Hosts supply text and source names. This function performs no I/O.
 */
export declare function load(source: string | readonly Source[]): {
    /** Project concrete fields and resolve defaults. Omit optional fields. */
    evaluate: (name?: string) => import("./evaluate.js").Evaluation;
    /** Export compact JSON with UTF-16-sorted object keys. Throws CueError on failure. */
    exportJson: (name?: string) => string;
    /** Compile a reusable shape validator for already parsed JSON-compatible input. */
    compile: (name: string) => import("./compiler.js").Validator;
    /** Unify external JSON-compatible data with a named schema and return a concrete value. */
    complete: (name: string, input: unknown) => import("./evaluate.js").Evaluation;
    /** Export the selected compiled shape as JSON Schema draft 2020-12. */
    jsonSchema: (name: string) => {
        [key: string]: import("./evaluate.js").Json;
    };
    /** Generate TypeScript declarations and list constraints left to runtime. */
    types: (nameOrNames: string | readonly string[], options?: TypeOptions) => import("./types.js").TypeOutput;
};
/** Compile a reusable boolean validator for a named CUE definition. */
export declare function compileCueValidator(source: string, definition: string): (input: unknown) => boolean;
