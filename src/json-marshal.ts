import { CueBytes } from "./bytes.js";
import { CueError, limits, present } from "./ast.js";
import type { Path, Span } from "./ast.js";
import { inputSpan } from "./data.js";
import { literalInterpolation } from "./interpolation.js";
import { resolveDeferred } from "./deferred.js";
import { encodeJson, issue, projectExport } from "./evaluate.js";
import type { ExportProjection, Json } from "./evaluate.js";
import { isNumeric } from "./numeric.js";
import { stringOrder, stringOrderWork } from "./ordering.js";
import { choice } from "./value.js";
import type { Budget, Choice, Struct } from "./value.js";

function quote(text: string): string {
  return JSON.stringify(text).replace(/[\u2028\u2029]/g, (character) => character === "\u2028" ? "\\u2028" : "\\u2029");
}

export type FieldOrders = readonly Pick<Struct["fields"], "keys">[];

interface FieldNode {
  readonly name: string;
  readonly next: Set<FieldNode>;
  readonly previous: Set<FieldNode>;
}

interface Component {
  readonly names: string[];
  readonly next: Set<Component>;
  incoming: number;
}

function components(nodes: Iterable<FieldNode>, spend: () => void): Map<FieldNode, Component> {
  const seen = new Set<FieldNode>();
  const finished: FieldNode[] = [];
  for (const node of nodes) {
    if (seen.has(node)) continue;

    seen.add(node);
    const stack = [{ node, edges: node.next.values() }];
    // Use explicit stacks so a long authored field chain cannot exhaust the host stack.
    while (stack.length > 0) {
      spend();
      const frame = present(stack.at(-1));
      const edge = frame.edges.next();
      if (edge.done) {
        finished.push(frame.node);
        stack.pop();
      } else if (!seen.has(edge.value)) {
        seen.add(edge.value);
        stack.push({ node: edge.value, edges: edge.value.next.values() });
      }
    }
  }

  const groups = new Map<FieldNode, Component>();
  for (const node of finished.reverse()) {
    if (groups.has(node)) continue;

    const group: Component = { names: [], next: new Set(), incoming: 0 };
    groups.set(node, group);
    const pending = [node];
    while (pending.length > 0) {
      spend();
      const member = present(pending.pop());
      group.names.push(member.name);
      for (const predecessor of member.previous) {
        spend();
        if (groups.has(predecessor)) continue;

        groups.set(predecessor, group);
        pending.push(predecessor);
      }
    }
  }

  return groups;
}

function conjunctionOrder(orders: FieldOrders, budget: Budget, span: Span): string[] {
  const nodes = new Map<string, FieldNode>();
  const spend = () => budget.consume(span);
  for (const order of orders) {
    let previous: FieldNode | undefined;
    for (const name of order.keys()) {
      spend();
      let node = nodes.get(name);
      if (!node) {
        node = { name, next: new Set(), previous: new Set() };
        nodes.set(name, node);
      }

      if (previous) {
        previous.next.add(node);
        node.previous.add(previous);
      }

      previous = node;
    }
  }

  const groups = components(nodes.values(), spend);
  for (const [node, group] of groups) {
    for (const next of node.next) {
      spend();
      const successor = present(groups.get(next));
      if (successor === group || group.next.has(successor)) continue;

      group.next.add(successor);
      successor.incoming++;
    }
  }

  const compare = (left: string, right: string) => {
    budget.consume(span, stringOrderWork(left, right));
    return stringOrder(left, right);
  };
  const ready: Component[] = [];
  for (const group of new Set(groups.values())) {
    group.names.sort(compare);
    if (group.incoming === 0) ready.push(group);
  }

  const descending = (a: Component, b: Component) => compare(present(b.names[0]), present(a.names[0]));
  ready.sort(descending);
  const result: string[] = [];
  while (ready.length > 0) {
    const group = present(ready.pop());
    for (const name of group.names) result.push(name);

    let added = false;
    for (const successor of group.next) {
      spend();
      if (--successor.incoming === 0) {
        ready.push(successor);
        added = true;
      }
    }

    if (added) ready.sort(descending);
  }

  return result;
}

export function marshalJsonText(
  value: Choice,
  stream: boolean,
  budget: Budget,
  span: Span,
  fieldOrders?: Pick<WeakMap<Struct, FieldOrders>, "get">,
): string {
  const checkSize = (size: number, path: Path, at: readonly Span[]) => {
    if (size > limits.string) throw issue("limit", "JSON marshaling exceeds the string limit", path, at);

    budget.consume(span, 1 + Math.ceil(size / 32));
  };
  const projection: ExportProjection<string> = {
    omitHiddenRequirements: true,
    ...(stream ? { listRoot: true } : {}),
    scalar(value, constraint, path) {
      let text: string;
      if (isNumeric(value)) {
        const external = fieldOrders === undefined && constraint.numberText === undefined &&
          constraint.sources.includes(inputSpan);
        if (constraint.numberText === null || (constraint.type === "float" && constraint.numberText === undefined && !external)) {
          throw issue("unsupported", "JSON marshaling cannot establish the CUE number spelling", path, constraint.sources);
        }

        text = constraint.numberText ?? (external ? present(literalInterpolation(constraint, span, true)) : String(value));
      } else {
        text = value instanceof CueBytes
          ? quote(value.toBase64())
          : typeof value === "string" ? quote(value) : JSON.stringify(value);
      }

      checkSize(text.length, path, constraint.sources);
      return text;
    },
    list(items, path, at) {
      const rootStream = stream && path.length === 0;
      const length = items.reduce((total, item) => total + item.length + 1, rootStream ? 0 : 1);
      checkSize(items.length === 0 && !rootStream ? 2 : length, path, at);
      if (rootStream) return items.length === 0 ? "" : items.join("\n") + "\n";

      return "[" + items.join(",") + "]";
    },
    struct(entries, atom, path) {
      let ordered = entries;
      const external = fieldOrders === undefined && atom.sources.length === 1 && atom.sources[0] === inputSpan;
      if (entries.length > 1 && atom.authoredFieldOrder !== true && !external) {
        const orders = fieldOrders?.get(atom);
        if (orders === undefined) {
          throw issue("unsupported", "JSON marshaling cannot establish the authored CUE field order", path, atom.sources);
        }

        const values = new Map(entries);
        ordered = conjunctionOrder(orders, budget, span).flatMap((name) => {
          const text = values.get(name);
          return text === undefined ? [] : [[name, text] as const];
        });
        if (ordered.length !== entries.length) {
          throw issue("unsupported", "JSON marshaling cannot order generated CUE fields", path, atom.sources);
        }
      }

      const members = ordered.map(([key, text]) => quote(key) + ":" + text);
      const length = members.reduce((total, member) => total + member.length + 1, 1);
      checkSize(members.length === 0 ? 2 : length, path, atom.sources);
      return "{" + members.join(",") + "}";
    },
    signature(text) {
      budget.consume(span, 1 + Math.ceil(text.length / 8));
      const document = stream && (text === "" || text.endsWith("\n"))
        ? "[" + text.trimEnd().replaceAll("\n", ",") + "]"
        : text;
      const parsed: Json = JSON.parse(document);
      return encodeJson(parsed);
    },
  };

  return projectExport(value, projection);
}

export function marshalJson(
  value: Choice,
  stream: boolean,
  deferred: boolean,
  budget: Budget,
  span: Span,
  fieldOrders: Pick<WeakMap<Struct, FieldOrders>, "get">,
): Choice {
  const sources = [span];
  try {
    const literal = marshalJsonText(deferred ? resolveDeferred(value) : value, stream, budget, span, fieldOrders);
    return choice({ kind: "scalar", type: "string", literal, sources });
  } catch (error) {
    if (!(error instanceof CueError)) throw error;
    const { code } = error.diagnostic;
    if (code === "unsupported" || code === "limit") {
      throw new CueError({ ...error.diagnostic, sources: [span, ...error.diagnostic.sources] });
    }

    return { branches: [], sources: [span, ...error.diagnostic.sources] };
  }
}
