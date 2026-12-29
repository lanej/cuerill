import { arithmeticResult, arithmeticSource } from "./arithmetic-plan.js";
import type { ArithmeticExpression, ArithmeticStep, ArithmeticValue } from "./arithmetic-plan.js";
import { present } from "./ast.js";
import type { Scalar, Span } from "./ast.js";
import {
  classifyCallArgument,
  invalidCallArgument,
  pendingCallArgument,
  unresolvedCallArgument,
} from "./call-argument.js";
import type { CallArgument, CallArgumentKind } from "./call-argument.js";
import type { ContentTest } from "./string-tests.js";
import type { Budget, Choice, OperandReference } from "./value.js";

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
      readonly arguments: readonly ScalarCallArgument[];
      readonly fixed?: never;
    }
  | {
      readonly validator: ContentTest["kind"];
      readonly fixed: Choice;
      readonly call?: never;
      readonly arguments: readonly [];
    };

export interface NestedScalarCall {
  readonly kind: "call";
  readonly call: ScalarCall;
  readonly arguments: readonly ScalarCallArgument[];
  readonly span: Span;
}

export type ScalarCallArgument = CallArgument | NestedScalarCall | ArithmeticExpression;

export interface ScalarArgumentReaders {
  readonly read: (source: OperandReference, kind: CallArgumentKind) => CallArgument;
  readonly arithmetic: (expression: ArithmeticExpression, kind: CallArgumentKind) => ScalarCallArgument;
}

export function arithmeticCallArgument(
  value: ArithmeticValue | undefined,
  kind: CallArgumentKind,
  span: Span,
): CallArgument {
  return value === undefined ? undefined : classifyCallArgument(kind, arithmeticResult(value, span));
}

export function isNestedScalarCall(argument: unknown): argument is NestedScalarCall {
  return typeof argument === "object" && argument !== null && "kind" in argument && argument.kind === "call";
}

export function visitScalarCallSources(
  args: readonly ScalarCallArgument[],
  spend: () => void,
  visit: (source: OperandReference) => void,
  visitArithmetic: (steps: readonly ArithmeticStep[]) => void,
): void {
  for (const argument of args) {
    spend();
    if (isNestedScalarCall(argument)) visitScalarCallSources(argument.arguments, spend, visit, visitArithmetic);
    else if (arithmeticSource(argument)) visitArithmetic(argument.steps);
    else if (typeof argument === "object") visit(argument);
  }
}

export function concreteScalarArguments(
  args: readonly ScalarCallArgument[],
): args is readonly (string | number | bigint)[] {
  return args.every((arg) => typeof arg === "string" || typeof arg === "number" || typeof arg === "bigint");
}

export function resolveScalarArguments(
  args: readonly ScalarCallArgument[],
  call: ScalarCall,
  offset: number,
  span: Span,
  budget: Budget,
  readers: ScalarArgumentReaders,
  final: boolean,
): ScalarCallArgument[] {
  return args.map((arg, index) => {
    budget.consume(span);
    return resolveScalarArgument(arg, present(call.parameters[index + offset]), budget, readers, final);
  });
}

export function resolveScalarArgument(
  arg: ScalarCallArgument,
  kind: CallArgumentKind,
  budget: Budget,
  readers: ScalarArgumentReaders,
  final: boolean,
): ScalarCallArgument {
  if (typeof arg !== "object") return arg;

  if (arithmeticSource(arg)) return readers.arithmetic(arg, kind);

  if (!isNestedScalarCall(arg)) return readers.read(arg, kind);

  const value = resolveScalarInvocation(arg, budget, readers, final);
  if (value === undefined || typeof value === "symbol" || isNestedScalarCall(value)) return value;

  return classifyCallArgument(kind, { kind: "scalar", type: arg.call.result, literal: value, sources: [arg.span] });
}

export function resolveScalarInvocation(
  invocation: NestedScalarCall,
  budget: Budget,
  readers: ScalarArgumentReaders,
  final: boolean,
): Scalar | NestedScalarCall | typeof unresolvedCallArgument | typeof pendingCallArgument | undefined {
  const { arguments: args, call, span } = invocation;
  const operands = resolveScalarArguments(args, call, 0, span, budget, readers, final);
  if (operands.includes(undefined)) return undefined;

  if (final && operands.includes(unresolvedCallArgument)) return unresolvedCallArgument;

  // An invalid invocation is a failed subexpression, rather than a concrete
  // value of the wrong kind passed to the outer expression.
  if (operands.includes(invalidCallArgument)) return undefined;

  if (operands.some((operand) => typeof operand === "symbol")) {
    return final ? unresolvedCallArgument : pendingCallArgument;
  }

  return concreteScalarArguments(operands) ? call.run(operands, span, budget) : { ...invocation, arguments: operands };
}
