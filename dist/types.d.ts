import type { Choice } from "./value.js";
export interface TypeOutput {
    readonly declaration: string;
    readonly runtimeOnly: readonly string[];
}
export declare function generate(value: Choice, name: string): TypeOutput;
