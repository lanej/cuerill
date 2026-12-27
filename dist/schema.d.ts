import type { Json } from "./evaluate.js";
import type { Choice } from "./value.js";
/** Project the external JSON shape validator, not CUE's completion semantics. */
export declare function generateSchema(value: Choice): {
    [key: string]: Json;
};
