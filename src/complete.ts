import { DataReader } from "./data.js";
import { CueError } from "./ast.js";
import { evaluate } from "./evaluate.js";
import type { Evaluation } from "./evaluate.js";
import { Budget, meet } from "./value.js";
import type { Choice } from "./value.js";

export function complete(schema: Choice, input: unknown, deferred = false): Evaluation {
  try {
    const data = new DataReader().read(input, []);
    return evaluate(meet(schema, data, new Budget()), deferred);
  } catch (error) {
    if (error instanceof CueError) {
      return { ok: false, error: error.diagnostic };
    }

    throw error;
  }
}
