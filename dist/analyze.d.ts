import type { CueFile } from "./ast.js";
import type { Choice, FieldValue } from "./value.js";
export interface ProgramModel {
    readonly root: Choice;
    readonly definitions: ReadonlyMap<string, Choice>;
    readonly deferred: boolean;
    readonly fields: ReadonlyMap<string, FieldValue>;
}
export declare function analyze(files: readonly CueFile[]): ProgramModel;
