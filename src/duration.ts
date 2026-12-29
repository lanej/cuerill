// Keep parsing and formatting consistent with the Go time package. See NOTICE.
const signedMagnitude = 1n << 63n;
const nanosecond = 1n;
const microsecond = 1000n;
const millisecond = 1000n * microsecond;
const second = 1000n * millisecond;
const minute = 60n * second;
const hour = 60n * minute;

const units = new Map([
  ["ns", nanosecond],
  ["us", microsecond],
  ["µs", microsecond],
  ["μs", microsecond],
  ["ms", millisecond],
  ["s", second],
  ["m", minute],
  ["h", hour],
]);

function digitAt(text: string, index: number): number | undefined {
  const digit = text.charCodeAt(index) - 48;
  return digit >= 0 && digit < 10 ? digit : undefined;
}

export function parseDuration(text: string): bigint | undefined {
  const negative = text[0] === "-";
  let offset = negative || text[0] === "+" ? 1 : 0;
  if (text.length - offset === 1 && text[offset] === "0") return 0n;

  if (offset === text.length) return undefined;

  let total = 0n;
  while (offset < text.length) {
    const componentStart = offset;
    let whole = 0n;
    for (let digit = digitAt(text, offset); digit !== undefined; digit = digitAt(text, ++offset)) {
      whole = whole * 10n + BigInt(digit);
      if (whole > signedMagnitude) return undefined;
    }

    const wholeDigits = offset - componentStart;
    let fraction = 0n;
    let scale = 1;
    if (text[offset] === ".") {
      const fractionStart = ++offset;
      let retainDigit = true;
      for (let digit = digitAt(text, offset); digit !== undefined; digit = digitAt(text, ++offset)) {
        if (!retainDigit) continue;

        const next = fraction * 10n + BigInt(digit);
        retainDigit = next <= signedMagnitude;
        if (retainDigit) {
          fraction = next;
          scale *= 10;
        }
      }

      if (wholeDigits === 0 && offset === fractionStart) return undefined;
    } else if (wholeDigits === 0) {
      return undefined;
    }

    const unitStart = offset;
    while (offset < text.length && text[offset] !== "." && digitAt(text, offset) === undefined) offset++;

    const unit = units.get(text.slice(unitStart, offset));
    if (unit === undefined) return undefined;

    // Go scales the retained fraction in binary64 before truncating to nanoseconds.
    const nanos = whole * unit + BigInt(Math.trunc(Number(fraction) * (Number(unit) / scale)));
    if (nanos > signedMagnitude) return undefined;

    // Match the pinned parser's unsigned accumulation before its signed range check.
    total = BigInt.asUintN(64, total + nanos);
    if (total > signedMagnitude) return undefined;
  }

  if (negative) return -total;

  return total < signedMagnitude ? total : undefined;
}

function formatUnit(value: bigint, unit: bigint, places: number): string {
  const fraction = value % unit;
  const integer = String(value / unit);
  return fraction === 0n ? integer : integer + "." + String(fraction).padStart(places, "0").replace(/0+$/, "");
}

export function formatDuration(nanos: bigint): string | undefined {
  // The CUE binding clamps integers that fit its unsigned magnitude check.
  const magnitude = nanos < 0n ? -nanos : nanos;
  if (magnitude >= signedMagnitude * 2n) return undefined;

  if (nanos === 0n) return "0s";

  const negative = nanos < 0n;
  const maximum = negative ? signedMagnitude : signedMagnitude - 1n;
  const value = magnitude > maximum ? maximum : magnitude;
  const sign = negative ? "-" : "";
  if (value < second) {
    if (value < microsecond) return sign + String(value) + "ns";

    if (value < millisecond) return sign + formatUnit(value, microsecond, 3) + "µs";

    return sign + formatUnit(value, millisecond, 6) + "ms";
  }

  const hours = value >= hour ? String(value / hour) + "h" : "";
  const minutes = value >= minute ? String((value % hour) / minute) + "m" : "";
  return sign + hours + minutes + formatUnit(value % minute, second, 9) + "s";
}
