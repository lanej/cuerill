import type { Scalar, Span } from "./ast.js";
import type { CallArgument, CallArgumentKind } from "./call-argument.js";
import type { ContentTest } from "./string-tests.js";
import type { Budget, Choice } from "./value.js";

export interface ScalarCall {
  readonly module: "strings" | "time";
  readonly name: string;
  readonly parameters: readonly CallArgumentKind[];
  readonly result: "string" | "int" | "bool";
  readonly test?: ContentTest["kind"];
  readonly run: (args: readonly (Scalar | undefined)[], span: Span, budget: Budget) => Scalar | undefined;
}

export type ScalarCallPlan =
  | {
      readonly call: ScalarCall;
      readonly validator?: ContentTest["kind"];
      readonly arguments: readonly CallArgument[];
      readonly fixed?: never;
    }
  | {
      readonly validator: ContentTest["kind"];
      readonly fixed: Choice;
      readonly call?: never;
      readonly arguments: readonly [];
    };
