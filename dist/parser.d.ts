import type { CueFile } from "./ast.js";
/** Parse source text with source coordinates. This stage performs no evaluation. */
export declare function parse(source: string, file?: string): CueFile;
