/**
 * Both dates are inclusive-exclusive: nights = checkOut - checkIn.
 * A booking for the 1st → 3rd is 2 nights.
 */
export const nightsBetween = (checkIn: Date, checkOut: Date): number => {
  const ms = checkOut.getTime() - checkIn.getTime();
  return Math.max(1, Math.round(ms / (1000 * 60 * 60 * 24)));
};

/**
 * Two ranges [aStart, aEnd) and [bStart, bEnd) overlap iff
 *   aStart < bEnd AND bStart < aEnd
 */
export const rangesOverlap = (
  aStart: Date,
  aEnd: Date,
  bStart: Date,
  bEnd: Date
): boolean => aStart < bEnd && bStart < aEnd;

/**
 * Enumerate every calendar day from checkIn (inclusive) to checkOut (exclusive).
 * Returns YYYY-MM-DD strings.
 */
export const eachDay = (from: Date, to: Date): string[] => {
  const days: string[] = [];
  const cursor = new Date(from);
  cursor.setUTCHours(0, 0, 0, 0);
  const end = new Date(to);
  end.setUTCHours(0, 0, 0, 0);

  while (cursor < end) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
};