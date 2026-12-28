import { present } from "./ast.js";
import { unicodeFoldPairs, unicodePropertyIndex, unicodePropertyRanges } from "./re2-unicode-data.js";

export type Range = readonly [low: number, high: number];

const properties = new Map<number, readonly Range[]>();
let foldPairs: readonly Range[] | undefined;

function readFoldPairs(): readonly Range[] {
  const values = unicodeFoldPairs.split(",");
  const pairs: Range[] = [];
  let rune = 0;
  for (let index = 0; index < values.length; index += 2) {
    rune += Number.parseInt(present(values[index]), 36);
    pairs.push([rune, Number.parseInt(present(values[index + 1]), 36)]);
  }

  return pairs;
}

export function addCaseFold(
  ranges: Range[],
  low: number,
  high: number,
  charge: (units: number) => void,
): void {
  // Decode the fixed-size table at most once per runtime.
  foldPairs ??= readFoldPairs();

  let left = 0;
  let right = foldPairs.length;
  while (left < right) {
    const middle = (left + right) >>> 1;
    if (present(foldPairs[middle])[0] < low) left = middle + 1;
    else right = middle;
  }

  charge(1 + Math.ceil(Math.log2(foldPairs.length)));
  for (let index = left; index < foldPairs.length; index++) {
    const [from, to] = present(foldPairs[index]);
    if (from > high) break;

    charge(1);
    if (to < low || to > high) ranges.push([to, to]);
  }
}

export function unicodeProperty(
  name: string,
  folded: boolean,
  charge: (units: number) => void,
): readonly Range[] | undefined {
  const key = name.replace(/[ _-]/g, "").replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  if (!Object.hasOwn(unicodePropertyIndex, key)) return undefined;

  const indices = present(unicodePropertyIndex[key]);
  const index = indices[folded ? 1 : 0];
  const encoding = present(unicodePropertyRanges[index]);
  // Charge the same units even after decoding so validation is independent of cache state.
  charge(1 + encoding.length);
  const cached = properties.get(index);
  if (cached !== undefined) return cached;

  const parts = encoding === "" ? [] : encoding.split(",");
  const ranges: Range[] = [];
  let start = 0;
  for (let offset = 0; offset < parts.length; offset += 2) {
    start += Number.parseInt(present(parts[offset]), 36);
    const end = start + Number.parseInt(present(parts[offset + 1]), 36);
    ranges.push([start, end]);
    start = end + 1;
  }

  properties.set(index, ranges);
  return ranges;
}
