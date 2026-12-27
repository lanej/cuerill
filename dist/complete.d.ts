import type { Evaluation } from "./evaluate.js";
import type { Choice } from "./value.js";
export declare function complete(schema: Choice, input: unknown, deferred?: boolean): Evaluation;
