import { sameScalar } from "./numeric.js";
import { fail, limits, present } from "./ast.js";
import type { Scalar, Span } from "./ast.js";
import { violatesPresentListConstraints } from "./list-constraints.js";
import {
  invalidDefinition,
  missingHiddenRequirement,
  presentOperandBranches,
  recursiveBody,
  requireResolvedConditionalFields,
} from "./value.js";
import type { Budget, Choice, Constraint, FieldValue } from "./value.js";

export type Concrete =
  | (Constraint & { readonly literal: Scalar })
  | { readonly kind: "list"; readonly items: readonly Concrete[] }
  | { readonly kind: "struct"; readonly fields: ReadonlyMap<string, Concrete> };

/** A pending-field lookup opts into incomplete diagnostics for deferred operands. */
export function concreteOperand(
  value: Choice,
  budget: Budget,
  span: Span,
  depth = 0,
  pendingField?: (field: FieldValue) => boolean,
): Concrete | undefined {
  budget.consume(span);
  if (depth > limits.depth) {
    fail("limit", "CUE operand nesting limit exceeded", span);
  }

  const branches = presentOperandBranches(value, (units) => {
    budget.consume(span, units);
  });
  const atom = branches[0];
  if (!atom) {
    return undefined;
  }

  if (atom.kind === "scalar" && "literal" in atom) {
    for (const branch of branches) {
      const textUnits = branch.kind === "scalar" && typeof branch.literal === "string" ? branch.literal.length : 0;
      budget.consume(span, 1 + Math.ceil(textUnits / 32));
      if (branch.kind !== "scalar" || branch.type !== atom.type || !sameScalar(branch.literal, atom.literal)) {
        fail("unsupported", "A CUE operand must resolve to a single concrete value", span);
      }
    }

    return { ...atom, literal: atom.literal };
  }

  if (branches.length > 1 || atom.kind === "scalar") {
    const code = pendingField !== undefined && branches.length === 1 ? "incomplete" : "unsupported";
    fail(code, "A CUE operand must resolve to a single concrete value", span);
  }

  if (atom.kind === "list") {
    if (atom.lengthBounds?.withoutShape === true) {
      fail("unsupported", "A CUE list operand needs a shape as well as a length bound", span);
    }

    if (
      violatesPresentListConstraints(atom, (units) => {
        budget.consume(span, units);
      })
    ) {
      if (depth === 0) return undefined;

      fail("unsupported", "A nested CUE list constraint conflict requires deferred evaluation", span);
    }

    const items: Concrete[] = [];
    for (const item of atom.prefix) {
      const entry = concreteOperand(item, budget, present(item.sources[0]), depth + 1, pendingField);
      if (!entry) {
        return undefined;
      }

      items.push(entry);
    }

    return { kind: "list", items };
  }

  if (atom.kind === "recursive") return concreteOperand(recursiveBody(atom), budget, span, depth + 1, pendingField);

  requireResolvedConditionalFields(atom, span);
  if (missingHiddenRequirement(atom, budget) || invalidDefinition(atom, budget, depth)) return undefined;

  const fields = new Map<string, Concrete>();
  for (const [label, field] of atom.fields) {
    budget.consume(span, 1 + Math.ceil(label.length / 32));
    if (field.presence === "optional") {
      continue;
    }

    const fieldSpan = present(field.value.sources[0]);
    if (pendingField?.(field) === true || (pendingField !== undefined && field.presence === "required")) {
      fail("incomplete", "A CUE operand requires all regular field values", fieldSpan);
    }

    if (field.presence === "required" || field.references !== undefined) {
      fail("unsupported", "A CUE operand requires all regular field values", fieldSpan);
    }

    const entry = concreteOperand(field.value, budget, fieldSpan, depth + 1, pendingField);
    if (!entry) {
      return undefined;
    }

    fields.set(label, entry);
  }

  return { kind: "struct", fields };
}
