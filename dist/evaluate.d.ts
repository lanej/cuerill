import { CueError } from "./ast.js";
import type { Diagnostic, ErrorCode, Path, Scalar, Span } from "./ast.js";
import type { Choice } from "./value.js";
export type Json = Scalar | Json[] | {
    [key: string]: Json;
};
export declare function issue(code: ErrorCode, message: string, path: Path, sources: readonly Span[]): CueError;
export type Evaluation = {
    readonly ok: true;
    readonly value: Json;
} | {
    readonly ok: false;
    readonly error: Diagnostic;
};
export declare function evaluate(value: Choice, deferred?: boolean): Evaluation;
export declare function exportJson(value: Choice, deferred?: boolean): string;
