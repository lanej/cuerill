function asciiDigit(value: string, offset: number): boolean {
  const digit = value.charCodeAt(offset) - 48;

  return digit >= 0 && digit <= 9;
}

function decimal(value: string, offset: number, digits: number): number {
  let result = 0;
  for (let index = offset; index < offset + digits; index++) {
    const digit = value.charCodeAt(index) - 48;
    if (!(digit >= 0 && digit <= 9)) return -1;

    result = result * 10 + digit;
  }

  return result;
}

function hasCalendarDay(value: string): boolean {
  if (value[4] !== "-" || value[7] !== "-") return false;

  const year = decimal(value, 0, 4);
  const month = decimal(value, 5, 2);
  const day = decimal(value, 8, 2);
  if (year < 0 || month < 1 || month > 12 || day < 1) return false;

  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  if (month === 2) return day <= (leap ? 29 : 28);

  return day <= (month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
}

export function isCalendarDate(value: string): boolean {
  return value.length === 10 && hasCalendarDay(value);
}

export function isTimestamp(value: string): boolean {
  if (value[10] !== "T" || !hasCalendarDay(value)) return false;

  // CUE v0.17 uses Go's permissive layout parser when the fast path fails.
  const hourDigits = value[12] === ":" ? 1 : 2;
  const hour = decimal(value, 11, hourDigits);
  const colon = 11 + hourDigits;
  if (hour < 0 || hour > 23 || value[colon] !== ":" || value[colon + 3] !== ":") return false;

  const minute = decimal(value, colon + 1, 2);
  const second = decimal(value, colon + 4, 2);
  if (minute < 0 || minute > 59 || second < 0 || second > 59) return false;

  let zone = colon + 6;
  if (value[zone] === "." || value[zone] === ",") {
    zone++;
    if (!asciiDigit(value, zone)) return false;

    do {
      zone++;
    } while (asciiDigit(value, zone));
  }

  const sign = value[zone];
  if (sign === "Z") return zone + 1 === value.length;

  if ((sign !== "+" && sign !== "-") || zone + 6 !== value.length || value[zone + 3] !== ":") return false;

  const offsetHours = decimal(value, zone + 1, 2);
  const offsetMinutes = decimal(value, zone + 4, 2);

  return offsetHours >= 0 && offsetHours <= 24 && offsetMinutes >= 0 && offsetMinutes <= 60;
}
