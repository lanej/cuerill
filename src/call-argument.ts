import { fail, present } from "./ast.js";
import type { Atom, OperandReference } from "./value.js";

export function readTextArgument(atom: Atom | undefined): string | undefined {
  return atom?.kind === "scalar" && typeof atom.literal === "string" ? atom.literal : undefined;
}

export function readIntegerArgument(atom: Atom | undefined): number | undefined {
  if (atom?.kind !== "scalar" || atom.type !== "int") return undefined;

  if (typeof atom.literal === "bigint") {
    fail("unsupported", "CUE standard-library count exceeds the supported JavaScript range", present(atom.sources[0]));
  }

  return typeof atom.literal === "number" ? atom.literal : undefined;
}

export type CallArgumentKind = "string" | "int" | "exactInt";

export const invalidCallArgument = Symbol("invalid CUE call argument kind");
export const pendingCallArgument = Symbol("incomplete CUE call argument");
export const unresolvedCallArgument = Symbol("unresolved CUE call argument expression");

type CallArgumentState =
  | string
  | number
  | bigint
  | typeof invalidCallArgument
  | typeof pendingCallArgument
  | typeof unresolvedCallArgument
  | undefined;

export type CallArgument = CallArgumentState | OperandReference;

export function readCallArgument(
  kind: CallArgumentKind,
  argument: Atom | undefined,
): number | bigint | string | undefined {
  if (kind === "string") return readTextArgument(argument);

  if (kind === "int") return readIntegerArgument(argument);

  if (argument?.kind !== "scalar" || argument.type !== "int") return undefined;

  const literal = argument.literal;
  return typeof literal === "bigint" || typeof literal === "number" ? literal : undefined;
}

export function classifyCallArgument(kind: CallArgumentKind, argument: Atom): CallArgumentState {
  if (argument.kind !== "scalar") return invalidCallArgument;

  if (argument.literal === undefined) {
    const type = kind === "exactInt" ? "int" : kind;

    return argument.type === "any" || argument.type === type || (type === "int" && argument.type === "number")
      ? pendingCallArgument
      : invalidCallArgument;
  }

  return readCallArgument(kind, argument) ?? invalidCallArgument;
}
