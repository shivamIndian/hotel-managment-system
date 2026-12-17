/**
 * Utilities for parsing, formatting, and comparing simulated hotel time.
 *
 * The API returns `hotel_time` on every response (commonly `HH:MM`, `HH:MM:SS`,
 * or an ISO-8601 timestamp). All comparisons and deadlines operate in hotel minutes
 * from midnight (00:00 = 0, 06:00 = 360, 22:00 = 1320).
 */

export const HOTEL_DAY_START_MINUTES = 6 * 60; // 06:00
export const HOTEL_DAY_END_MINUTES = 22 * 60; // 22:00

/**
 * Parses a hotel time string into minutes since midnight [0..1440+].
 * Supports:
 * - "HH:MM" or "H:MM"
 * - "HH:MM:SS"
 * - "YYYY-MM-DDTHH:MM(:SS)Z?" or "YYYY-MM-DD HH:MM(:SS)"
 * - "2:30 PM" / "2:30pm" / "14:30"
 */
export function parseHotelTimeToMinutes(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  // ISO-like or space-separated date+time: extract the time portion.
  const isoMatch = trimmed.match(/(?:T|\s)(\d{1,2}):(\d{2})(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/i);
  if (isoMatch) {
    const hours = Number(isoMatch[1]);
    const minutes = Number(isoMatch[2]);
    if (isValidClock(hours, minutes)) {
      return hours * 60 + minutes;
    }
  }

  // 12-hour format with AM/PM, e.g. "2:30 PM" or "9am"
  const amPmMatch = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (amPmMatch) {
    let hours = Number(amPmMatch[1]);
    const minutes = amPmMatch[2] ? Number(amPmMatch[2]) : 0;
    const meridiem = amPmMatch[3].toLowerCase();
    if (hours >= 1 && hours <= 12 && minutes >= 0 && minutes < 60) {
      if (meridiem === 'am' && hours === 12) hours = 0;
      if (meridiem === 'pm' && hours !== 12) hours += 12;
      return hours * 60 + minutes;
    }
  }

  // 24-hour format HH:MM or HH:MM:SS
  const hhmmMatch = trimmed.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (hhmmMatch) {
    const hours = Number(hhmmMatch[1]);
    const minutes = Number(hhmmMatch[2]);
    if (isValidClock(hours, minutes)) {
      return hours * 60 + minutes;
    }
  }

  return null;
}

function isValidClock(hours: number, minutes: number): boolean {
  return Number.isInteger(hours) && Number.isInteger(minutes) && hours >= 0 && hours <= 24 && minutes >= 0 && minutes < 60;
}

/**
 * Formats minutes since midnight back to HH:MM (24-hour).
 */
export function formatMinutesAsHotelTime(totalMinutes: number): string {
  const clamped = Math.max(0, Math.round(totalMinutes));
  const hours = Math.floor(clamped / 60);
  const minutes = clamped % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/**
 * Normalizes a hotel time string to HH:MM if parseable, otherwise returns original trimmed text.
 */
export function normalizeHotelTime(value: string): string {
  const mins = parseHotelTimeToMinutes(value);
  return mins === null ? value.trim() : formatMinutesAsHotelTime(mins);
}

/**
 * Adds a positive or negative minute offset to a hotel time string.
 */
export function addHotelMinutes(hotelTime: string, deltaMinutes: number): string | null {
  const mins = parseHotelTimeToMinutes(hotelTime);
  if (mins === null) {
    return null;
  }
  return formatMinutesAsHotelTime(mins + deltaMinutes);
}

/**
 * Returns (target - current) in hotel minutes. Positive means target is in the future.
 */
export function diffHotelMinutes(currentHotelTime: string, targetHotelTime: string): number | null {
  const current = parseHotelTimeToMinutes(currentHotelTime);
  const target = parseHotelTimeToMinutes(targetHotelTime);
  if (current === null || target === null) {
    return null;
  }
  return target - current;
}

/**
 * Returns the earliest (smallest) hotel time string among valid candidates.
 */
export function earliestHotelTime(times: Array<string | undefined | null>): string | null {
  let bestStr: string | null = null;
  let bestMins = Infinity;
  for (const t of times) {
    if (!t) continue;
    const mins = parseHotelTimeToMinutes(t);
    if (mins !== null && mins < bestMins) {
      bestMins = mins;
      bestStr = formatMinutesAsHotelTime(mins);
    }
  }
  return bestStr;
}
