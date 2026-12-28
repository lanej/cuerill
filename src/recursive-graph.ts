import { present } from "./ast.js";
import type { Span } from "./ast.js";
import type { Budget } from "./value.js";

/** Strongly connected components that contain at least one cycle. */
export function cyclicGroups<T>(
  graph: ReadonlyMap<T, ReadonlySet<T>>,
  budget: Budget,
  span: Span,
): readonly (readonly T[])[] {
  const incoming = new Map<T, T[]>();
  for (const node of graph.keys()) {
    budget.consume(span);
    incoming.set(node, []);
  }

  const order: T[] = [];
  const seen = new Set<T>();
  // Record finishing order without using the JavaScript call stack.
  for (const root of graph.keys()) {
    if (seen.has(root)) continue;

    seen.add(root);
    const stack = [{ node: root, edges: present(graph.get(root)).values() }];
    while (stack.length > 0) {
      budget.consume(span);
      const frame = present(stack[stack.length - 1]);
      const edge = frame.edges.next();
      if (edge.done === true) {
        order.push(frame.node);
        stack.pop();
      } else {
        const target = edge.value;
        present(incoming.get(target)).push(frame.node);
        if (!seen.has(target)) {
          seen.add(target);
          stack.push({ node: target, edges: present(graph.get(target)).values() });
        }
      }
    }
  }

  const groups: T[][] = [];
  seen.clear();
  for (const root of order.reverse()) {
    if (seen.has(root)) continue;

    const group: T[] = [];
    const stack = [root];
    seen.add(root);
    while (stack.length > 0) {
      budget.consume(span);
      const node = present(stack.pop());
      group.push(node);
      for (const target of present(incoming.get(node))) {
        budget.consume(span);
        if (!seen.has(target)) {
          seen.add(target);
          stack.push(target);
        }
      }
    }

    if (group.length > 1 || graph.get(root)?.has(root) === true) groups.push(group);
  }
  return groups;
}
