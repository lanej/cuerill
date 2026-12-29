const maxJsonDepth = 10_000;
const jsonNumber = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function whitespace(character: string | undefined): boolean {
  return character === " " || character === "\t" || character === "\r" || character === "\n";
}

function skipSpace(text: string, offset: number): number {
  while (whitespace(text[offset])) offset++;

  return offset;
}

function stringEnd(text: string, start: number): number | undefined {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === "\\") index++;
    else if (text[index] === '"') return index + 1;
  }

  return undefined;
}

function containerEnd(text: string, start: number): number | undefined {
  let depth = 1;
  for (let index = start + 1; index < text.length; index++) {
    const current = text[index];
    if (current === '"') {
      const end = stringEnd(text, index);
      if (end === undefined) return undefined;

      index = end - 1;
    } else if (current === "{" || current === "[") {
      if (++depth > maxJsonDepth) return undefined;
    } else if (current === "}" || current === "]") {
      if (--depth === 0) return index + 1;
    }
  }

  return undefined;
}

export function validJson(text: string): boolean {
  try {
    JSON.parse(text);
  } catch {
    return false;
  }

  const start = skipSpace(text, 0);
  const head = text[start];
  return (head !== "{" && head !== "[") || containerEnd(text, start) !== undefined;
}

function valueEnd(text: string, start: number): number | undefined {
  switch (text[start]) {
    case "{":
    case "[":
      return containerEnd(text, start);
    case '"':
      return stringEnd(text, start);
    case "t":
      return text.startsWith("true", start) ? start + 4 : undefined;
    case "f":
      return text.startsWith("false", start) ? start + 5 : undefined;
    case "n":
      return text.startsWith("null", start) ? start + 4 : undefined;
    default:
      jsonNumber.lastIndex = start;
      return jsonNumber.test(text) ? jsonNumber.lastIndex : undefined;
  }
}

export function jsonStream(text: string, visit: (document: string) => void): boolean {
  let offset = skipSpace(text, 0);
  while (offset < text.length) {
    const end = valueEnd(text, offset);
    if (end === undefined) return false;

    const document = text.slice(offset, end);
    if (!validJson(document)) return false;

    visit(document);
    offset = skipSpace(text, end);
  }

  return true;
}

export function* jsonTokens(text: string): Generator<readonly [string, number]> {
  let offset = skipSpace(text, 0);
  while (offset < text.length) {
    const start = offset;
    const c = text[offset];
    if (c === '"') {
      offset = stringEnd(text, offset) ?? text.length;
    } else if (c === "{" || c === "}" || c === "[" || c === "]" || c === ":" || c === ",") {
      offset++;
    } else {
      do {
        offset++;
      } while (offset < text.length && !whitespace(text[offset]) && !",]}".includes(text.charAt(offset)));
    }

    yield [text.slice(start, offset), offset];
    offset = skipSpace(text, offset);
  }
}
