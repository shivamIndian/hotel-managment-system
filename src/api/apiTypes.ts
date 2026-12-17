import { z } from 'zod';

export const ALLOWED_TOPICS = [
  'room_problem',
  'noise',
  'late_arrival',
  'early_checkin',
  'refund',
  'lost_property',
  'safety',
  'question',
] as const;

export type AllowedTopic = (typeof ALLOWED_TOPICS)[number];

export type RoomCategory = 'single' | 'double' | 'family';

/**
 * Documented POST request schemas (strictly matching API specification).
 */
export const AssignRequestSchema = z.object({
  booking_id: z.union([z.string().min(1), z.number().int()]),
  room: z.number().int().positive(),
});
export type AssignRequest = z.infer<typeof AssignRequestSchema>;

export const CleanRequestSchema = z.object({
  room: z.number().int().positive(),
});
export type CleanRequest = z.infer<typeof CleanRequestSchema>;

export const RepairRequestSchema = z.object({
  room: z.number().int().positive(),
});
export type RepairRequest = z.infer<typeof RepairRequestSchema>;

export const ReplyRequestSchema = z.object({
  message_id: z.string().min(1),
  text: z.string().min(1),
  topics: z.array(z.enum(ALLOWED_TOPICS)).min(1),
  escalate: z.boolean(),
});
export type ReplyRequest = z.infer<typeof ReplyRequestSchema>;

/**
 * Base GET/POST response envelope: every documented response includes `hotel_time`.
 * We use looseObject so actual live payloads with additional fields can be inspected
 * without failing validation, while surfacing any missing expected fields explicitly.
 */
export const BaseResponseSchema = z.looseObject({
  hotel_time: z.string(),
});

export interface NormalizedStatus {
  hotelTime: string;
  dayFinished: boolean;
  statusText: string;
  raw: Record<string, unknown>;
}

export interface NormalizedRoom {
  room: number;
  floor: number;
  type: RoomCategory;
  clean: boolean;
  occupied: boolean;
  broken: boolean;
  cleaningInProgress: boolean;
  repairInProgress: boolean;
  assignedBookingId: string | null;
  attributesText: string;
  raw: Record<string, unknown>;
}

export interface NormalizedBooking {
  bookingId: string;
  guestName: string;
  roomType: RoomCategory;
  comments: string;
  status: string;
  assignedRoom: number | null;
  arrivalTime: string | null;
  checkoutTime: string | null;
  checkedIn: boolean;
  checkedOut: boolean;
  cancelled: boolean;
  raw: Record<string, unknown>;
}

export interface NormalizedEvent {
  eventId: string;
  type: string;
  hotelTime: string | null;
  payload: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export interface NormalizedEventsPage {
  hotelTime: string;
  events: NormalizedEvent[];
  nextCursor: string | null;
  raw: Record<string, unknown>;
}

/**
 * Derives floor and room type from the deterministic hotel layout rules:
 * - Room 304 -> floor 3
 * - Ending in 1 or 2 -> single
 * - Ending in 3 or 4 -> double
 * - Ending in 5 -> family
 */
export function deriveRoomMetadata(roomNumber: number): { floor: number; type: RoomCategory } {
  const floor = Math.floor(roomNumber / 100);
  const unit = roomNumber % 10;
  let type: RoomCategory = 'double';
  if (unit === 1 || unit === 2) {
    type = 'single';
  } else if (unit === 3 || unit === 4) {
    type = 'double';
  } else if (unit === 5) {
    type = 'family';
  }
  return { floor, type };
}

export function parseRoomCategory(value: unknown, fallbackRoomNumber?: number): RoomCategory {
  if (typeof value === 'string') {
    const lower = value.toLowerCase().trim();
    if (lower.includes('family') || lower.includes('suite') || lower.includes('triple') || lower === '3') {
      return 'family';
    }
    if (lower.includes('double') || lower.includes('twin') || lower === '2') {
      return 'double';
    }
    if (lower.includes('single') || lower === '1') {
      return 'single';
    }
  }
  if (typeof fallbackRoomNumber === 'number') {
    return deriveRoomMetadata(fallbackRoomNumber).type;
  }
  return 'single';
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return null;
}

function pickNumber(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
      return Number(val.trim());
    }
  }
  return null;
}

function pickBoolean(obj: Record<string, unknown>, keys: string[]): boolean | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') {
      return val;
    }
  }
  return null;
}

export function normalizeStatusResponse(rawInput: unknown): {
  data: NormalizedStatus;
  warnings: string[];
} {
  const raw = asRecord(rawInput);
  const warnings: string[] = [];
  const base = BaseResponseSchema.safeParse(raw);
  const hotelTime = base.success ? base.data.hotel_time : pickString(raw, ['hotel_time', 'time']) ?? '06:00';
  if (!base.success) {
    warnings.push('GET /status missing expected string field `hotel_time`.');
  }

  const statusText =
    pickString(raw, ['status', 'state', 'day_status', 'phase', 'run_status']) ?? 'running';
  const explicitFinished = pickBoolean(raw, ['finished', 'is_finished', 'ended', 'completed', 'day_ended']);
  const statusIndicatesDone = /finish|end|done|complete|closed|stopped/i.test(statusText);

  return {
    data: {
      hotelTime,
      dayFinished: explicitFinished === true || statusIndicatesDone,
      statusText,
      raw,
    },
    warnings,
  };
}

export function normalizeRoomsResponse(rawInput: unknown): {
  hotelTime: string;
  rooms: NormalizedRoom[];
  warnings: string[];
} {
  const raw = asRecord(rawInput);
  const warnings: string[] = [];
  const hotelTime = pickString(raw, ['hotel_time']) ?? '06:00';
  if (typeof raw.hotel_time !== 'string') {
    warnings.push('GET /rooms missing `hotel_time`.');
  }

  const candidateList = Array.isArray(rawInput)
    ? rawInput
    : Array.isArray(raw.rooms)
      ? raw.rooms
      : Array.isArray(raw.data)
        ? raw.data
        : null;

  if (!candidateList) {
    warnings.push('GET /rooms did not contain a `rooms` array; inspect actual response schema.');
    return { hotelTime, rooms: [], warnings };
  }

  const rooms: NormalizedRoom[] = [];
  for (const item of candidateList) {
    const rec = asRecord(item);
    const roomNum = pickNumber(rec, ['room', 'room_number', 'number', 'id']);
    if (roomNum === null) {
      warnings.push(`GET /rooms entry missing numeric room identifier: ${JSON.stringify(rec)}`);
      continue;
    }

    const derived = deriveRoomMetadata(roomNum);
    const floor = pickNumber(rec, ['floor']) ?? derived.floor;
    const type = rec.type || rec.room_type || rec.category
      ? parseRoomCategory(rec.type ?? rec.room_type ?? rec.category, roomNum)
      : derived.type;

    const statusStr = (pickString(rec, ['status', 'state', 'condition']) ?? '').toLowerCase();
    const cleaningStatusStr = (pickString(rec, ['cleaning_status', 'housekeeping_status']) ?? '').toLowerCase();
    const maintenanceStatusStr = (pickString(rec, ['maintenance_status', 'repair_status']) ?? '').toLowerCase();

    const cleanBool = pickBoolean(rec, ['clean', 'is_clean']);
    const dirtyBool = pickBoolean(rec, ['dirty', 'is_dirty', 'needs_cleaning']);
    const occupiedBool = pickBoolean(rec, ['occupied', 'is_occupied']);
    const freeBool = pickBoolean(rec, ['free', 'is_free', 'available', 'is_available']);
    const brokenBool = pickBoolean(rec, ['broken', 'is_broken', 'needs_repair', 'out_of_order', 'damaged']);
    const cleaningActiveBool = pickBoolean(rec, [
      'cleaning',
      'is_cleaning',
      'cleaning_in_progress',
      'cleaner_inside',
    ]);
    const repairActiveBool = pickBoolean(rec, [
      'repairing',
      'is_repairing',
      'repair_in_progress',
      'repairer_inside',
      'technician_inside',
    ]);

    const assignedBookingId = pickString(rec, [
      'occupied_by',
      'booking_id',
      'current_booking_id',
      'guest_booking_id',
    ]);
    const guestOnRoom = pickString(rec, ['guest', 'guest_name']);

    const clean =
      cleanBool !== null
        ? cleanBool
        : dirtyBool !== null
          ? !dirtyBool
          : statusStr === 'dirty' || cleaningStatusStr === 'dirty'
            ? false
            : true;

    const statusIndicatesOccupied =
      statusStr === 'occupied' ||
      statusStr === 'checked_in' ||
      statusStr === 'in_house' ||
      statusStr === 'busy' ||
      statusStr === 'taken';

    const occupied =
      occupiedBool !== null
        ? occupiedBool
        : freeBool !== null
          ? !freeBool
          : statusIndicatesOccupied || Boolean(assignedBookingId) || Boolean(guestOnRoom);

    const broken =
      brokenBool !== null
        ? brokenBool
        : statusStr === 'broken' ||
            statusStr === 'out_of_order' ||
            statusStr === 'maintenance' ||
            maintenanceStatusStr === 'broken'
          ? true
          : false;

    const cleaningInProgress =
      cleaningActiveBool ?? (statusStr === 'cleaning' || cleaningStatusStr === 'in_progress');
    const repairInProgress =
      repairActiveBool ?? (statusStr === 'repairing' || maintenanceStatusStr === 'in_progress');

    // Collect any descriptive metadata fields (notes, features, view, quiet, etc.) for preference matching
    const descriptorParts: string[] = [];
    for (const [k, v] of Object.entries(rec)) {
      if (['features', 'amenities', 'tags', 'notes', 'description', 'view', 'facing', 'attributes'].includes(k)) {
        descriptorParts.push(`${k}:${JSON.stringify(v)}`);
      } else if (typeof v === 'boolean' && v && ['quiet', 'balcony', 'accessible', 'step_free', 'renovated', 'corner'].includes(k)) {
        descriptorParts.push(k);
      }
    }

    rooms.push({
      room: roomNum,
      floor,
      type,
      clean,
      occupied,
      broken,
      cleaningInProgress,
      repairInProgress,
      assignedBookingId,
      attributesText: descriptorParts.join(' ').toLowerCase(),
      raw: rec,
    });
  }

  return { hotelTime, rooms, warnings };
}

export function normalizeBookingsResponse(rawInput: unknown): {
  hotelTime: string;
  bookings: NormalizedBooking[];
  page: number;
  pages: number;
  warnings: string[];
} {
  const raw = asRecord(rawInput);
  const warnings: string[] = [];
  const hotelTime = pickString(raw, ['hotel_time']) ?? '06:00';
  const page = pickNumber(raw, ['page']) ?? 1;
  const pages = pickNumber(raw, ['pages', 'total_pages']) ?? 1;
  if (typeof raw.hotel_time !== 'string') {
    warnings.push('GET /bookings missing `hotel_time`.');
  }

  const candidateLists: unknown[][] = [];
  if (Array.isArray(rawInput)) {
    candidateLists.push(rawInput);
  } else {
    for (const key of ['bookings', 'data', 'arrivals', 'expected', 'in_house']) {
      if (Array.isArray(raw[key])) {
        candidateLists.push(raw[key] as unknown[]);
      }
    }
  }

  const candidateList = candidateLists.length > 0 ? candidateLists.flat() : null;

  if (!candidateList) {
    warnings.push('GET /bookings did not contain a `bookings` array; inspect actual response schema.');
    return { hotelTime, bookings: [], page, pages, warnings };
  }

  const bookings: NormalizedBooking[] = [];
  for (const item of candidateList) {
    const rec = asRecord(item);
    const bookingId = pickString(rec, ['booking_id', 'id']);
    if (!bookingId) {
      warnings.push(`GET /bookings entry missing booking_id: ${JSON.stringify(rec)}`);
      continue;
    }

    const status = (pickString(rec, ['status', 'state']) ?? 'confirmed').toLowerCase();
    const assignedRoom = pickNumber(rec, ['room', 'assigned_room', 'room_number']);
    const roomType = parseRoomCategory(
      rec.room_type ?? rec.type ?? rec.category ?? rec.requested_room_type,
      assignedRoom ?? undefined,
    );
    const comments =
      pickString(rec, ['comments', 'comment', 'notes', 'special_requests', 'preferences', 'requests']) ?? '';
    const guestName = pickString(rec, ['guest_name', 'guest', 'name']) ?? `Guest-${bookingId}`;
    const arrivalTime = pickString(rec, ['arrival_time', 'check_in_time', 'checkin_time', 'eta']);
    const checkoutTime = pickString(rec, ['checkout_time', 'check_out_time', 'departure_time']);

    const checkedIn =
      pickBoolean(rec, ['checked_in', 'is_checked_in']) ??
      (status === 'checked_in' || status === 'occupied' || status === 'in_house');
    const checkedOut =
      pickBoolean(rec, ['checked_out', 'is_checked_out']) ??
      (status === 'checked_out' || status === 'departed' || status === 'completed');
    const cancelled =
      pickBoolean(rec, ['cancelled', 'canceled', 'is_cancelled']) ??
      (status === 'cancelled' || status === 'canceled' || status === 'no_show' || status === 'left');

    bookings.push({
      bookingId,
      guestName,
      roomType,
      comments,
      status,
      assignedRoom,
      arrivalTime,
      checkoutTime,
      checkedIn,
      checkedOut,
      cancelled,
      raw: rec,
    });
  }

  return { hotelTime, bookings, page, pages, warnings };
}

export function normalizeEventsResponse(rawInput: unknown): {
  data: NormalizedEventsPage;
  warnings: string[];
} {
  const raw = asRecord(rawInput);
  const warnings: string[] = [];
  const hotelTime = pickString(raw, ['hotel_time']) ?? '06:00';
  if (typeof raw.hotel_time !== 'string') {
    warnings.push('GET /events missing `hotel_time`.');
  }

  const candidateList = Array.isArray(raw.events)
    ? raw.events
    : Array.isArray(raw.data)
      ? raw.data
      : Array.isArray(rawInput)
        ? rawInput
        : null;

  if (!candidateList) {
    warnings.push('GET /events did not contain an `events` array; inspect actual response schema.');
    return {
      data: { hotelTime, events: [], nextCursor: null, raw },
      warnings,
    };
  }

  const events: NormalizedEvent[] = [];
  for (const item of candidateList) {
    const rec = asRecord(item);
    const eventId = pickString(rec, ['event_id', 'id']);
    if (!eventId) {
      warnings.push(`GET /events item missing event_id: ${JSON.stringify(rec)}`);
      continue;
    }

    const type = (pickString(rec, ['type', 'event_type', 'kind', 'event']) ?? 'unknown').toLowerCase();
    const eventHotelTime = pickString(rec, ['hotel_time', 'time', 'timestamp', 'created_at']);
    const nestedPayload = asRecord(rec.payload ?? rec.data);
    const payload = Object.keys(nestedPayload).length > 0 ? { ...rec, ...nestedPayload } : rec;

    events.push({
      eventId,
      type,
      hotelTime: eventHotelTime,
      payload,
      raw: rec,
    });
  }

  const lastEventId = events.length > 0 ? events[events.length - 1].eventId : null;
  return {
    data: {
      hotelTime,
      events,
      nextCursor: lastEventId,
      raw,
    },
    warnings,
  };
}
