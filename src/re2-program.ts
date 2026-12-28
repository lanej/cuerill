import { fail, present } from "./ast.js";
import type { Span } from "./ast.js";
import type { Anchor, RegexNode } from "./re2-syntax.js";

type Instruction =
  | { readonly kind: "accept" }
  | { readonly kind: "fork"; readonly left: number; readonly right: number }
  | { readonly kind: "anchor"; readonly anchor: Anchor; readonly next: number }
  | { readonly kind: "rune"; readonly ranges: Extract<RegexNode, { kind: "rune" }>["ranges"]; readonly next: number };

export interface RegexProgram {
  readonly work: number;
  test(text: string): boolean;
}

const programLimit = 4096;

function word(value: number): boolean {
  return value === 95 || (value >= 48 && value <= 57) || (value >= 65 && value <= 90) || (value >= 97 && value <= 122);
}

function includes(ranges: Extract<Instruction, { kind: "rune" }>["ranges"], code: number): boolean {
  let start = 0;
  let end = ranges.length;
  while (start < end) {
    const index = (start + end) >>> 1;
    const [low, high] = present(ranges[index]);
    if (code < low) {
      end = index;
    } else if (code > high) {
      start = index + 1;
    } else {
      return true;
    }
  }
  return false;
}

function anchored(anchor: Anchor, previous: number, code: number, boundary: boolean): boolean {
  switch (anchor) {
    case "start":
      return previous === -1;
    case "end":
      return code === -1;
    case "lineStart":
      return previous === -1 || previous === 10;
    case "lineEnd":
      return code === -1 || code === 10;
    case "word":
      return boundary;
    case "notWord":
      return !boundary;
  }
}

export function compileRegexProgram(node: RegexNode, span: Span, charge: (units: number) => void): RegexProgram {
  const instructions: Instruction[] = [];
  let work = 0;

  function append(instruction: Instruction): number {
    const index = instructions.length;
    if (index === programLimit) fail("limit", "CUE regex program exceeds 4096 instructions", span);

    charge(1);
    instructions.push(instruction);
    work += instruction.kind === "rune" ? 3 + Math.ceil(Math.log2(1 + instruction.ranges.length)) : 3;
    return index;
  }

  function compile(value: RegexNode, next: number): number {
    charge(1);
    switch (value.kind) {
      case "rune":
        return append({ kind: "rune", ranges: value.ranges, next });
      case "anchor":
        return append({ kind: "anchor", anchor: value.anchor, next });
      case "sequence": {
        let first = next;
        for (let i = value.nodes.length - 1; i >= 0; i--) first = compile(present(value.nodes[i]), first);

        return first;
      }
      case "alternation": {
        let first = compile(present(value.nodes[0]), next);
        for (const option of value.nodes.slice(1)) {
          first = append({ kind: "fork", left: first, right: compile(option, next) });
        }
        return first;
      }
      case "repeat": {
        let first = next;
        const { minimum, maximum } = value;
        if (maximum === Infinity) {
          const loop = append({ kind: "fork", left: next, right: next });
          instructions[loop] = { kind: "fork", left: compile(value.node, loop), right: next };
          first = loop;
        } else {
          for (let i = minimum; i < maximum; i++) {
            first = append({ kind: "fork", left: compile(value.node, first), right: first });
          }
        }

        for (let i = 0; i < minimum; i++) first = compile(value.node, first);

        return first;
      }
    }
  }

  const start = compile(node, append({ kind: "accept" }));

  return {
    work,
    test(text) {
      const visited = new Uint32Array(instructions.length);
      let pending: number[] = [];
      let next: number[] = [];
      let previous = -1;
      let offset = 0;
      let code = text.codePointAt(offset) ?? -1;
      let position = 1;

      // Each instruction is visited at most once per input position.
      // Starting a new thread here makes the same program a substring matcher.
      for (;;) {
        pending.push(start);
        const boundary = word(previous) !== word(code);
        while (pending.length > 0) {
          const index = present(pending.pop());
          if (visited[index] === position) continue;

          visited[index] = position;
          const instruction = present(instructions[index]);
          switch (instruction.kind) {
            case "accept":
              return true;
            case "fork":
              pending.push(instruction.left, instruction.right);
              break;
            case "anchor":
              if (anchored(instruction.anchor, previous, code, boundary)) pending.push(instruction.next);

              break;
            case "rune":
              if (code !== -1 && includes(instruction.ranges, code)) next.push(instruction.next);

              break;
          }
        }
        if (code === -1) return false;

        previous = code;
        offset += code <= 0xffff ? 1 : 2;
        code = text.codePointAt(offset) ?? -1;
        position++;
        const empty = pending;
        pending = next;
        next = empty;
      }
    },
  };
}
