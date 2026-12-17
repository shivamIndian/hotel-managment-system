import { NormalizedRoom, RoomCategory } from '../api/apiTypes.js';
import { PersistedBookingRecord } from '../utils/persistence.js';

export interface GuestPreferences {
  stepFree: boolean;
  preferredRoom: number | null;
  preferredFloors: number[];
  avoidFloors: number[];
  avoidRooms: number[];
  quietPreferred: boolean;
  needsExtraSpace: boolean;
  impliedMinCategory: RoomCategory | null;
  requestedTags: string[];
  rawComments: string;
}

export interface RoomScoreBreakdown {
  room: number;
  score: number;
  reasons: string[];
}

export interface RoomSelectionResult {
  selectedRoom: NormalizedRoom | null;
  preferences: GuestPreferences;
  candidatesEvaluated: number;
  topCandidates: RoomScoreBreakdown[];
  rejectionSummary: string[];
}

const ROOM_TYPE_RANK: Record<RoomCategory, number> = {
  single: 1,
  double: 2,
  family: 3,
};

export function getRoomTypeRank(type: RoomCategory): number {
  return ROOM_TYPE_RANK[type];
}

/**
 * Extracts structured room preferences and hard accessibility constraints
 * from guest booking comments and raw booking metadata.
 */
export function parseGuestPreferences(
  comments: string,
  raw?: Record<string, unknown>,
): GuestPreferences {
  const text = (comments ?? '').trim();
  const lower = text.toLowerCase();

  const rawStepFree =
    raw?.step_free === true ||
    raw?.accessible === true ||
    raw?.wheelchair === true;

  const stepFreeRegex =
    /\b(step[- ]?free|wheelchair|mobility|accessible|disability|disabled|no stairs|avoid stairs|cannot climb|can't climb|ground floor|floor\s*1|1st\s*floor|first\s*floor|stroller|pram|walker|crutches|elderly)\b/i;
  const avoidFloor1Regex =
    /\b(not\s+(?:on\s+)?(?:floor\s*1|1st\s*floor|first\s*floor|ground\s*floor)|no\s+ground\s*floor|away\s+from\s+(?:the\s+)?(?:lobby|reception|ground))\b/i;

  const stepFree =
    rawStepFree ||
    (stepFreeRegex.test(lower) && !avoidFloor1Regex.test(lower));

  const preferredFloors: number[] = [];
  const avoidFloors: number[] = [];
  const avoidRooms: number[] = [];

  if (stepFree) {
    preferredFloors.push(1);
  }
  if (avoidFloor1Regex.test(lower)) {
    avoidFloors.push(1);
  }

  // Explicit floor mentions like "floor 3", "3rd floor", "third floor"
  const floorPatterns: Array<{ floor: number; regex: RegExp; avoidRegex: RegExp }> = [
    {
      floor: 1,
      regex: /\b(?:floor\s*1|1st\s*floor|first\s*floor|ground\s*floor)\b/i,
      avoidRegex: /\b(?:not|no|avoid)\s+(?:on\s+)?(?:floor\s*1|1st\s*floor|first\s*floor|ground\s*floor)\b/i,
    },
    {
      floor: 2,
      regex: /\b(?:floor\s*2|2nd\s*floor|second\s*floor)\b/i,
      avoidRegex: /\b(?:not|no|avoid)\s+(?:on\s+)?(?:floor\s*2|2nd\s*floor|second\s*floor)\b/i,
    },
    {
      floor: 3,
      regex: /\b(?:floor\s*3|3rd\s*floor|third\s*floor)\b/i,
      avoidRegex: /\b(?:not|no|avoid)\s+(?:on\s+)?(?:floor\s*3|3rd\s*floor|third\s*floor)\b/i,
    },
    {
      floor: 4,
      regex: /\b(?:floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\b/i,
      avoidRegex: /\b(?:not|no|avoid)\s+(?:on\s+)?(?:floor\s*4|4th\s*floor|fourth\s*floor|top\s*floor)\b/i,
    },
  ];

  for (const fp of floorPatterns) {
    if (fp.avoidRegex.test(lower)) {
      if (!avoidFloors.includes(fp.floor)) avoidFloors.push(fp.floor);
    } else if (fp.regex.test(lower)) {
      if (!preferredFloors.includes(fp.floor)) preferredFloors.push(fp.floor);
    }
  }

  // Explicit "floor X or higher/above" and "floor X or lower/below" ranges
  const rangeHighMatch = lower.match(
    /\b(?:floor\s*(\d)|(\d)(?:st|nd|rd|th)\s*floor)\s*(?:or\s+(?:higher|above|up)|and\s+(?:higher|above)|or\s+more|\+)\b/i,
  ) ?? lower.match(/\b(?:at\s+least|minimum)\s+(?:floor\s*(\d)|(\d)(?:st|nd|rd|th)\s*floor)\b/i);
  if (rangeHighMatch) {
    const minFloor = Number(rangeHighMatch[1] ?? rangeHighMatch[2]);
    if (minFloor >= 1 && minFloor <= 4) {
      for (let f = minFloor; f <= 4; f++) {
        if (!preferredFloors.includes(f)) preferredFloors.push(f);
      }
      for (let f = 1; f < minFloor; f++) {
        if (!avoidFloors.includes(f)) avoidFloors.push(f);
      }
    }
  }

  const rangeLowMatch = lower.match(
    /\b(?:floor\s*(\d)|(\d)(?:st|nd|rd|th)\s*floor)\s*(?:or\s+(?:lower|below)|and\s+(?:lower|below))\b/i,
  );
  if (rangeLowMatch && !stepFree) {
    const maxFloor = Number(rangeLowMatch[1] ?? rangeLowMatch[2]);
    if (maxFloor >= 1 && maxFloor <= 4) {
      for (let f = maxFloor; f >= 1; f--) {
        if (!preferredFloors.includes(f)) preferredFloors.push(f);
      }
      for (let f = maxFloor + 1; f <= 4; f++) {
        if (!avoidFloors.includes(f)) avoidFloors.push(f);
      }
    }
  }

  if (/\b(high\s*floor|higher\s*floor|upper\s*floor)\b/i.test(lower)) {
    for (const f of [4, 3]) {
      if (!preferredFloors.includes(f) && !avoidFloors.includes(f)) {
        preferredFloors.push(f);
      }
    }
  }
  if (/\b(low\s*floor|lower\s*floor)\b/i.test(lower) && !stepFree) {
    for (const f of [2, 1]) {
      if (!preferredFloors.includes(f) && !avoidFloors.includes(f)) {
        preferredFloors.push(f);
      }
    }
  }

  // Specific room request vs room avoidance
  let preferredRoom: number | null = null;
  const avoidRoomMatches = lower.matchAll(/\b(?:not|no|avoid|never)\s+(?:room\s*#?\s*)?([1-4]0[1-5])\b/gi);
  for (const m of avoidRoomMatches) {
    avoidRooms.push(Number(m[1]));
  }

  const roomMatches = lower.matchAll(/\b(?:room\s*#?\s*|prefer\s+|request\s+|want\s+)?([1-4]0[1-5])\b/gi);
  for (const m of roomMatches) {
    const candidate = Number(m[1]);
    if (!avoidRooms.includes(candidate)) {
      preferredRoom = candidate;
      break;
    }
  }

  const quietPreferred = /\b(quiet|peaceful|silent|silence|light\s*sleeper|street\s*noise|keeps\s+me\s+awake|away\s+from\s+(?:street|noise|elevator|lift|traffic))\b/i.test(
    lower,
  );

  const needsExtraSpace = /\b(cot|crib|baby|infant|toddler|child|children|kids|extra\s*bed|spacious|luggage|large\s+room|bigger\s+bed|larger\s+bed|bigger\s+room|larger\s+room)\b/i.test(
    lower,
  );

  let impliedMinCategory: RoomCategory | null = null;
  const childrenCount = typeof raw?.children === 'number' ? raw.children : 0;
  if (
    childrenCount >= 2 ||
    /\b(family\s*room|3\s*(?:guests|people|adults)|4\s*(?:guests|people|adults))\b/i.test(lower)
  ) {
    impliedMinCategory = 'family';
  } else if (
    childrenCount >= 1 ||
    /\b(bigger\s+bed|larger\s+bed|bigger\s+room|larger\s+room|double\s+bed|double\s+room|twin\s+beds?|two\s+beds?|sister\s+is\s+joining|brother\s+is\s+joining|friend\s+is\s+joining|partner\s+is\s+joining|wife\s+is\s+joining|husband\s+is\s+joining|joining\s+me|two\s+of\s+us|2\s*(?:guests|people|adults))\b/i.test(
      lower,
    )
  ) {
    impliedMinCategory = 'double';
  }

  const tagKeywords = [
    'quiet',
    'balcony',
    'view',
    'courtyard',
    'garden',
    'corner',
    'renovated',
    'bath',
    'bathtub',
    'tub',
    'shower',
    'pet',
    'allergy',
    'hypoallergenic',
    'desk',
    'work',
  ];
  const requestedTags = tagKeywords.filter((tag) => new RegExp(`\\b${tag}\\b`, 'i').test(lower));

  return {
    stepFree,
    preferredRoom,
    preferredFloors,
    avoidFloors,
    avoidRooms,
    quietPreferred,
    needsExtraSpace,
    impliedMinCategory,
    requestedTags,
    rawComments: text,
  };
}

export class RoomAllocationService {
  /**
   * Selects the best available, clean, unblocked, and suitable room for a booking
   * using deterministic scoring that respects hard constraints, guest comments,
   * and capacity preservation.
   */
  selectBestRoom(params: {
    booking: PersistedBookingRecord;
    rooms: NormalizedRoom[];
    activeBookings: PersistedBookingRecord[];
    blockedRooms: Record<string, { reason: string; untilHotelTime?: string | null }>;
    brokenRoomNumbers?: Set<number>;
  }): RoomSelectionResult {
    const { booking, rooms, activeBookings, blockedRooms, brokenRoomNumbers } = params;
    const preferences = parseGuestPreferences(booking.comments, booking.raw);
    if (booking.stepFreeRequired && !preferences.stepFree) {
      preferences.stepFree = true;
      if (!preferences.preferredFloors.includes(1)) {
        preferences.preferredFloors.unshift(1);
      }
    }
    const bookedRank = getRoomTypeRank(booking.roomType);
    const impliedRank = preferences.impliedMinCategory
      ? getRoomTypeRank(preferences.impliedMinCategory)
      : bookedRank;
    const requiredRank = Math.max(bookedRank, impliedRank);

    // Rooms already assigned to other active (non-cancelled, non-checked-out) bookings
    const reservedByOthers = new Set<number>();
    for (const other of activeBookings) {
      if (other.bookingId === booking.bookingId) continue;
      if (other.cancelled || other.checkedOut) continue;
      if (other.assignedRoom !== null) {
        reservedByOthers.add(other.assignedRoom);
      }
    }

    const rejectionSummary: string[] = [];
    const scored: RoomScoreBreakdown[] = [];

    for (const room of rooms) {
      if (room.occupied) {
        rejectionSummary.push(`Room ${room.room}: occupied`);
        continue;
      }
      if (!room.clean) {
        rejectionSummary.push(`Room ${room.room}: dirty`);
        continue;
      }
      if (room.broken || brokenRoomNumbers?.has(room.room)) {
        rejectionSummary.push(`Room ${room.room}: broken`);
        continue;
      }
      if (room.cleaningInProgress) {
        rejectionSummary.push(`Room ${room.room}: cleaning in progress`);
        continue;
      }
      if (room.repairInProgress) {
        rejectionSummary.push(`Room ${room.room}: repair in progress`);
        continue;
      }
      if (blockedRooms[String(room.room)]) {
        rejectionSummary.push(`Room ${room.room}: blocked (${blockedRooms[String(room.room)].reason})`);
        continue;
      }
      if (
        reservedByOthers.has(room.room) ||
        (room.assignedBookingId !== null && room.assignedBookingId !== booking.bookingId)
      ) {
        rejectionSummary.push(`Room ${room.room}: assigned to another booking`);
        continue;
      }

      const candidateRank = getRoomTypeRank(room.type);
      if (candidateRank < requiredRank) {
        rejectionSummary.push(
          `Room ${room.room}: too small (${room.type} < ${booking.roomType})`,
        );
        continue;
      }

      if (preferences.stepFree && room.floor !== 1) {
        rejectionSummary.push(`Room ${room.room}: floor ${room.floor} violates step-free requirement`);
        continue;
      }

      let score = 0;
      const reasons: string[] = [];

      // 1. Room size preservation vs extra-space / unknown-type protection
      const rankDiff = candidateRank - requiredRank;
      if (booking.roomTypeKnown === false) {
        // Booking arrived without any known room_type; avoid undersized singles when double/family are free
        if (room.type === 'double') {
          score += 180;
          reasons.push('unknown booked size -> prefer double');
        } else if (room.type === 'family') {
          score += 140;
          reasons.push('unknown booked size -> safe family fallback');
        } else {
          score += 40;
          reasons.push('unknown booked size -> single fallback');
        }
      } else if (preferences.needsExtraSpace && rankDiff > 0) {
        score += rankDiff === 1 ? 140 : 110;
        reasons.push(`extra-space upgrade (+${rankDiff})`);
      } else {
        if (rankDiff === 0) {
          score += 200;
          reasons.push('exact room size match');
        } else if (rankDiff === 1) {
          score += 80;
          reasons.push('1-tier larger room');
        } else {
          reasons.push('2-tier larger room');
        }
      }

      // 2. Explicit room number request / avoidance
      if (preferences.preferredRoom === room.room) {
        score += 500;
        reasons.push('matches requested room number');
      }
      if (preferences.avoidRooms.includes(room.room)) {
        score -= 400;
        reasons.push('guest asked to avoid this room');
      }

      // 3. Floor preferences
      if (preferences.preferredFloors.length > 0) {
        const idx = preferences.preferredFloors.indexOf(room.floor);
        if (idx === 0) {
          score += 240;
          reasons.push(`primary preferred floor ${room.floor}`);
        } else if (idx > 0) {
          score += 200;
          reasons.push(`preferred floor range ${room.floor}`);
        }
      }
      if (preferences.avoidFloors.includes(room.floor)) {
        score -= 400;
        reasons.push(`avoided floor ${room.floor}`);
      }

      // 4. Quiet preference
      if (preferences.quietPreferred) {
        if (room.attributesText.includes('quiet') || room.attributesText.includes('courtyard')) {
          score += 90;
          reasons.push('quiet room attribute');
        }
        if (room.attributesText.includes('noisy') || room.attributesText.includes('street') || room.attributesText.includes('elevator')) {
          score -= 90;
          reasons.push('potentially noisy attribute');
        }
        if (!preferences.stepFree) {
          score += room.floor * 15;
          reasons.push(`higher floor (${room.floor}) for quiet`);
        }
      }

      // 5. Attribute / keyword tag matches from GET /rooms metadata
      for (const tag of preferences.requestedTags) {
        if (room.attributesText.includes(tag)) {
          score += 65;
          reasons.push(`matches attribute "${tag}"`);
        }
      }

      // 6. Preserve floor-1 rooms for step-free guests when floor 1 is not requested
      if (!preferences.stepFree && !preferences.preferredFloors.includes(1) && room.floor === 1) {
        score -= 30;
        reasons.push('preserve floor 1 for step-free guests');
      }

      scored.push({ room: room.room, score, reasons });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.room - b.room;
    });

    const best = scored.length > 0 ? rooms.find((r) => r.room === scored[0].room) ?? null : null;

    return {
      selectedRoom: best,
      preferences,
      candidatesEvaluated: scored.length,
      topCandidates: scored.slice(0, 5),
      rejectionSummary,
    };
  }

  /**
   * Determines whether an already-assigned booking truly needs to be moved.
   * Business rule: "Do not move guests without a good reason."
   */
  shouldReassignExistingBooking(params: {
    booking: PersistedBookingRecord;
    rooms: NormalizedRoom[];
    blockedRooms: Record<string, { reason: string; untilHotelTime?: string | null }>;
  }): { shouldMove: boolean; reason: string | null } {
    const { booking, rooms, blockedRooms } = params;
    if (booking.assignedRoom === null || booking.cancelled || booking.checkedOut) {
      return { shouldMove: false, reason: null };
    }

    const assignedRoomObj = rooms.find((r) => r.room === booking.assignedRoom);
    if (!assignedRoomObj) {
      return { shouldMove: true, reason: `Assigned room ${booking.assignedRoom} no longer exists in room list` };
    }

    if (assignedRoomObj.broken) {
      return { shouldMove: true, reason: `Assigned room ${booking.assignedRoom} is broken` };
    }

    if (blockedRooms[String(booking.assignedRoom)]) {
      return {
        shouldMove: true,
        reason: `Assigned room ${booking.assignedRoom} is blocked: ${blockedRooms[String(booking.assignedRoom)].reason}`,
      };
    }

    const prefs = parseGuestPreferences(booking.comments, booking.raw);
    if ((booking.stepFreeRequired || prefs.stepFree) && assignedRoomObj.floor !== 1) {
      return {
        shouldMove: true,
        reason: `Step-free guest assigned to floor ${assignedRoomObj.floor} instead of floor 1`,
      };
    }

    if (getRoomTypeRank(assignedRoomObj.type) < getRoomTypeRank(booking.roomType)) {
      return {
        shouldMove: true,
        reason: `Assigned room ${booking.assignedRoom} (${assignedRoomObj.type}) is smaller than booked (${booking.roomType})`,
      };
    }

    return { shouldMove: false, reason: null };
  }
}
