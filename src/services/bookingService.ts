import { NormalizedBooking, NormalizedEvent, NormalizedRoom, parseRoomCategory } from '../api/apiTypes.js';
import { HotelApiClient } from '../api/hotelApi.js';
import { Logger } from '../utils/logger.js';
import { HotelStateSnapshot, PersistedBookingRecord } from '../utils/persistence.js';
import { addHotelMinutes, diffHotelMinutes, parseHotelTimeToMinutes } from '../utils/timeUtils.js';
import { RoomAllocationService, getRoomTypeRank, parseGuestPreferences } from './roomAllocationService.js';

export class BookingService {
  private readonly overdueAttemptAt = new Map<string, string>();

  constructor(
    private readonly api: HotelApiClient,
    private readonly allocationService: RoomAllocationService,
    private readonly logger: Logger,
  ) {}

  /**
   * Merges periodic GET /bookings report into local state without letting stale hourly
   * booking snapshots overwrite newer event-sourced state (cancellations, checkouts, assignments).
   */
  reconcileBookingsReport(state: HotelStateSnapshot, report: NormalizedBooking[], hotelTime: string): void {
    for (const item of report) {
      const existing = state.bookings[item.bookingId];
      if (!existing) {
        const prefs = parseGuestPreferences(item.comments, item.raw);
        const arrivedByStatus =
          item.status === 'arrived' || item.status === 'waiting' || item.status === 'pending_room';
        state.bookings[item.bookingId] = {
          bookingId: item.bookingId,
          guestName: item.guestName,
          roomType: item.roomType,
          roomTypeKnown: true,
          comments: item.comments,
          status: item.status,
          assignedRoom: item.assignedRoom,
          arrivalTime: item.arrivalTime,
          waitDeadlineHotelTime:
            arrivedByStatus && item.assignedRoom === null
              ? addHotelMinutes(item.arrivalTime ?? hotelTime, 30)
              : null,
          checkedIn: item.checkedIn,
          checkedOut: item.checkedOut,
          cancelled: item.cancelled,
          stepFreeRequired: prefs.stepFree,
          raw: item.raw,
        };
        continue;
      }

      // Preserve progressed local state if GET /bookings report is stale
      if (!existing.cancelled && item.cancelled) {
        existing.cancelled = true;
        existing.status = 'cancelled';
        existing.waitDeadlineHotelTime = null;
      }
      if (!existing.checkedOut && item.checkedOut) {
        existing.checkedOut = true;
        existing.checkedIn = false;
        existing.status = 'checked_out';
      }
      if (!existing.checkedIn && item.checkedIn && !existing.checkedOut && !existing.cancelled) {
        existing.checkedIn = true;
        existing.status = 'checked_in';
      }
      if (existing.assignedRoom === null && item.assignedRoom !== null && !existing.cancelled && !existing.checkedOut) {
        existing.assignedRoom = item.assignedRoom;
        existing.waitDeadlineHotelTime = null;
      }
      if (!existing.comments && item.comments) {
        existing.comments = item.comments;
        existing.stepFreeRequired = parseGuestPreferences(item.comments, item.raw).stepFree;
      }
      if (!existing.arrivalTime && item.arrivalTime) {
        existing.arrivalTime = item.arrivalTime;
      }
      if (existing.guestName?.startsWith('Guest-') && !item.guestName.startsWith('Guest-')) {
        existing.guestName = item.guestName;
      }
      if (!existing.raw) {
        existing.raw = item.raw;
        if (item.roomType !== 'single') {
          existing.roomType = item.roomType;
        }
        existing.stepFreeRequired = parseGuestPreferences(existing.comments, item.raw).stepFree;
      }
    }
  }

  /**
   * Handles booking and guest lifecycle events in chronological order.
   */
  handleBookingEvent(
    state: HotelStateSnapshot,
    event: NormalizedEvent,
    hotelTime: string,
  ): { triggerAllocation: boolean; dirtyRoomDetected: number | null; needsBookingsRefresh: boolean } {
    const p = event.payload;
    const bookingId = extractString(p, ['booking_id', 'id']);
    const roomNum = extractNumber(p, ['room', 'room_number']);
    const eventTime = event.hotelTime ?? hotelTime;
    const rawRoomTypeVal = p.room_type ?? p.category ?? p.requested_room_type;

    switch (event.type) {
      case 'booking.created':
      case 'booking_created':
      case 'new_booking': {
        if (!bookingId) break;
        const prior = state.bookings[bookingId];
        const comments = extractString(p, ['comments', 'comment', 'notes', 'special_requests', 'preferences']) ?? '';
        const roomType = parseRoomCategory(rawRoomTypeVal, roomNum ?? undefined);
        const prefs = parseGuestPreferences(comments, p);
        const arrivalTime = extractString(p, ['arrival_time', 'check_in_time', 'eta']);
        const status = (extractString(p, ['status']) ?? 'confirmed').toLowerCase();
        const isArrived = status === 'arrived' || status === 'waiting';

        // If a cancellation event arrived out of order before booking.created, preserve cancelled state!
        if (prior?.cancelled) {
          prior.guestName = extractString(p, ['guest_name', 'guest', 'name']) ?? prior.guestName;
          prior.roomType = roomType;
          prior.roomTypeKnown = rawRoomTypeVal !== undefined;
          prior.comments = comments;
          prior.arrivalTime = arrivalTime;
          prior.raw = p;
          this.logger.info({
            eventId: event.eventId,
            action: 'booking_created_already_cancelled',
            bookingId,
            hotelTime: eventTime,
            outcome: 'SKIPPED',
          });
          return { triggerAllocation: false, dirtyRoomDetected: null, needsBookingsRefresh: false };
        }

        state.bookings[bookingId] = {
          bookingId,
          guestName: extractString(p, ['guest_name', 'guest', 'name']) ?? `Guest-${bookingId}`,
          roomType,
          roomTypeKnown: rawRoomTypeVal !== undefined,
          comments,
          status,
          assignedRoom: roomNum,
          arrivalTime,
          waitDeadlineHotelTime: isArrived && roomNum === null ? addHotelMinutes(eventTime, 30) : null,
          checkedIn: status === 'checked_in',
          checkedOut: false,
          cancelled: false,
          stepFreeRequired: prefs.stepFree,
          raw: p,
        };

        this.logger.info({
          eventId: event.eventId,
          action: 'booking_created',
          bookingId,
          room: roomNum,
          hotelTime: eventTime,
          outcome: 'SUCCESS',
          details: { roomType, stepFree: prefs.stepFree, comments },
        });
        return { triggerAllocation: isArrived, dirtyRoomDetected: null, needsBookingsRefresh: false };
      }

      case 'booking.modified':
      case 'booking.updated':
      case 'booking_modified':
      case 'booking_updated': {
        if (!bookingId) break;
        const existing = state.bookings[bookingId] ?? {
          bookingId,
          roomType: parseRoomCategory(rawRoomTypeVal, roomNum ?? undefined),
          comments: '',
          status: 'confirmed',
          assignedRoom: null,
          checkedIn: false,
          checkedOut: false,
          cancelled: false,
        };

        if (rawRoomTypeVal !== undefined) {
          existing.roomType = parseRoomCategory(rawRoomTypeVal, roomNum ?? undefined);
          existing.roomTypeKnown = true;
        }
        const newComments = extractString(p, ['comments', 'comment', 'notes', 'special_requests', 'preferences']);
        if (newComments !== null) {
          existing.comments = newComments;
        }
        const newArrival = extractString(p, ['arrival_time', 'check_in_time', 'eta']);
        if (newArrival !== null) {
          existing.arrivalTime = newArrival;
        }
        existing.raw = existing.raw ? { ...existing.raw, ...p } : p;
        existing.stepFreeRequired = parseGuestPreferences(existing.comments, existing.raw).stepFree;
        state.bookings[bookingId] = existing;

        this.logger.info({
          eventId: event.eventId,
          action: 'booking_modified',
          bookingId,
          room: existing.assignedRoom,
          hotelTime: eventTime,
          outcome: 'SUCCESS',
          details: { roomType: existing.roomType, comments: existing.comments },
        });
        return {
          triggerAllocation: existing.status === 'arrived' || existing.status === 'waiting',
          dirtyRoomDetected: null,
          needsBookingsRefresh: false,
        };
      }

      case 'booking.cancelled':
      case 'booking_cancelled':
      case 'booking.canceled':
      case 'guest.left':
      case 'guest_left':
      case 'no_show': {
        if (!bookingId) break;
        const existing = state.bookings[bookingId] ?? {
          bookingId,
          roomType: 'single' as const,
          comments: '',
          status: event.type.includes('left') ? 'left' : 'cancelled',
          assignedRoom: null,
          checkedIn: false,
          checkedOut: false,
          cancelled: true,
        };
        existing.cancelled = true;
        existing.status = event.type.includes('left') ? 'left' : 'cancelled';
        existing.waitDeadlineHotelTime = null;
        existing.assignedRoom = null;
        state.bookings[bookingId] = existing;

        this.logger.warn({
          eventId: event.eventId,
          action: event.type,
          bookingId,
          hotelTime: eventTime,
          outcome: 'INFO',
        });
        return { triggerAllocation: false, dirtyRoomDetected: null, needsBookingsRefresh: false };
      }

      case 'guest.arrived':
      case 'guest_arrived':
      case 'arrival':
      case 'booking.arrived': {
        if (!bookingId) break;
        const hadExistingDetails = Boolean(state.bookings[bookingId]?.raw);
        const existing = state.bookings[bookingId] ?? {
          bookingId,
          guestName: extractString(p, ['guest_name', 'guest', 'name']) ?? `Guest-${bookingId}`,
          roomType: parseRoomCategory(rawRoomTypeVal, roomNum ?? undefined),
          roomTypeKnown: rawRoomTypeVal !== undefined,
          comments: extractString(p, ['comments', 'comment', 'notes', 'special_requests', 'preferences']) ?? '',
          status: 'arrived',
          assignedRoom: roomNum,
          checkedIn: false,
          checkedOut: false,
          cancelled: false,
        };

        const comments = extractString(p, ['comments', 'comment', 'notes', 'special_requests', 'preferences']);
        if (comments) {
          existing.comments = comments;
        }
        if (rawRoomTypeVal !== undefined) {
          existing.roomType = parseRoomCategory(rawRoomTypeVal, roomNum ?? undefined);
          existing.roomTypeKnown = true;
        }
        const guestName = extractString(p, ['guest_name', 'guest', 'name']);
        if (guestName && (!existing.guestName || existing.guestName.startsWith('Guest-'))) {
          existing.guestName = guestName;
        }
        existing.raw = existing.raw ? { ...existing.raw, ...p } : p;
        existing.stepFreeRequired = parseGuestPreferences(existing.comments, existing.raw).stepFree;
        existing.status = 'arrived';
        existing.arrivalTime = existing.arrivalTime ?? eventTime;
        if (existing.assignedRoom === null) {
          existing.waitDeadlineHotelTime = addHotelMinutes(eventTime, 30);
        }
        state.bookings[bookingId] = existing;

        this.logger.info({
          eventId: event.eventId,
          action: 'guest_arrived',
          bookingId,
          room: existing.assignedRoom,
          hotelTime: eventTime,
          outcome: 'SUCCESS',
          details: {
            roomType: existing.roomType,
            stepFree: existing.stepFreeRequired,
            waitDeadline: existing.waitDeadlineHotelTime,
            comments: existing.comments,
          },
        });
        return {
          triggerAllocation: true,
          dirtyRoomDetected: null,
          needsBookingsRefresh: !hadExistingDetails,
        };
      }

      case 'guest.checked_in':
      case 'guest_checked_in':
      case 'checkin':
      case 'room.assigned': {
        if (!bookingId) break;
        const existing = state.bookings[bookingId];
        if (existing) {
          existing.checkedIn = true;
          existing.status = 'checked_in';
          existing.waitDeadlineHotelTime = null;
          if (roomNum !== null) {
            existing.assignedRoom = roomNum;
          }
        }
        this.logger.info({
          eventId: event.eventId,
          action: 'guest_checked_in',
          bookingId,
          room: roomNum ?? existing?.assignedRoom ?? null,
          hotelTime: eventTime,
          outcome: 'SUCCESS',
        });
        return { triggerAllocation: false, dirtyRoomDetected: null, needsBookingsRefresh: false };
      }

      case 'guest.checked_out':
      case 'guest_checked_out':
      case 'checkout':
      case 'booking.checked_out': {
        let vacatedRoom = roomNum;
        if (bookingId && state.bookings[bookingId]) {
          const existing = state.bookings[bookingId];
          vacatedRoom = vacatedRoom ?? existing.assignedRoom;
          existing.checkedOut = true;
          existing.checkedIn = false;
          existing.status = 'checked_out';
          existing.waitDeadlineHotelTime = null;
        }
        if (vacatedRoom !== null) {
          state.dirtyRoomsSince[String(vacatedRoom)] =
            state.dirtyRoomsSince[String(vacatedRoom)] ?? eventTime;
        }
        this.logger.info({
          eventId: event.eventId,
          action: 'guest_checked_out',
          bookingId,
          room: vacatedRoom,
          hotelTime: eventTime,
          outcome: 'SUCCESS',
        });
        return { triggerAllocation: true, dirtyRoomDetected: vacatedRoom, needsBookingsRefresh: false };
      }

      default:
        return { triggerAllocation: false, dirtyRoomDetected: null, needsBookingsRefresh: false };
    }

    return { triggerAllocation: false, dirtyRoomDetected: null, needsBookingsRefresh: false };
  }

  /**
   * Allocates rooms for all waiting/arrived guests without a valid room assignment,
   * and checks if any existing assigned booking must be moved due to broken/blocked room.
   */
  async allocateWaitingGuests(
    state: HotelStateSnapshot,
    rooms: NormalizedRoom[],
    hotelTime: string,
  ): Promise<void> {
    const allActiveBookings = Object.values(state.bookings).filter(
      (b) => !b.cancelled && !b.checkedOut,
    );

    // 1. Check existing assignments only for mandatory moves (broken/blocked/hard constraint violation)
    for (const booking of allActiveBookings) {
      if (booking.assignedRoom === null) continue;
      const moveCheck = this.allocationService.shouldReassignExistingBooking({
        booking,
        rooms,
        blockedRooms: state.blockedRooms,
      });
      if (moveCheck.shouldMove) {
        this.logger.warn({
          action: 'reassign_required',
          bookingId: booking.bookingId,
          room: booking.assignedRoom,
          hotelTime,
          outcome: 'INFO',
          error: moveCheck.reason ?? undefined,
        });
        await this.assignRoomToBooking(state, booking, rooms, allActiveBookings, hotelTime);
      }
    }

    // 1.5 Expire arrived bookings whose 30-min wait window passed by > 5 min without assignment
    for (const booking of allActiveBookings) {
      if (booking.assignedRoom === null && booking.waitDeadlineHotelTime) {
        const rem = diffHotelMinutes(hotelTime, booking.waitDeadlineHotelTime);
        if (rem !== null && rem < -5) {
          booking.cancelled = true;
          booking.status = 'left';
          booking.waitDeadlineHotelTime = null;
          this.logger.warn({
            action: 'guest_wait_expired_locally',
            bookingId: booking.bookingId,
            hotelTime,
            outcome: 'INFO',
          });
        }
      }
    }

    // 2. Gather waiting/arrived guests without rooms, plus overdue expected bookings
    // whose arrivalTime passed by >= 4 hotel minutes (fallback if GET /events missed arrival)
    const waiting = allActiveBookings.filter((b) => {
      if (b.cancelled || b.checkedOut || b.assignedRoom !== null) return false;
      if (b.status === 'arrived' || b.status === 'waiting' || b.status === 'pending_room') {
        return true;
      }
      if ((b.status === 'expected' || b.status === 'confirmed') && b.arrivalTime) {
        const sinceArrival = diffHotelMinutes(b.arrivalTime, hotelTime);
        if (sinceArrival !== null && sinceArrival >= 4 && sinceArrival <= 28) {
          const lastAttempt = this.overdueAttemptAt.get(b.bookingId);
          const sinceAttempt = lastAttempt ? (diffHotelMinutes(lastAttempt, hotelTime) ?? 99) : 99;
          if (sinceAttempt >= 3) {
            this.overdueAttemptAt.set(b.bookingId, hotelTime);
            return true;
          }
        }
      }
      return false;
    });

    if (waiting.length === 0) return;

    // Sort waiting guests:
    // 1. Critical deadlines (<= 10 min remaining) first by earliest deadline
    // 2. Hard constraints (step-free, specific room request, larger room type) first
    // 3. Earliest arrival/deadline
    waiting.sort((a, b) => {
      const remA = a.waitDeadlineHotelTime ? (diffHotelMinutes(hotelTime, a.waitDeadlineHotelTime) ?? 999) : 999;
      const remB = b.waitDeadlineHotelTime ? (diffHotelMinutes(hotelTime, b.waitDeadlineHotelTime) ?? 999) : 999;
      const critA = remA <= 10;
      const critB = remB <= 10;
      if (critA !== critB) return critA ? -1 : 1;

      if (Boolean(a.stepFreeRequired) !== Boolean(b.stepFreeRequired)) {
        return a.stepFreeRequired ? -1 : 1;
      }

      const rankDiff = getRoomTypeRank(b.roomType) - getRoomTypeRank(a.roomType);
      if (rankDiff !== 0) return rankDiff;

      const minsA = parseHotelTimeToMinutes(a.waitDeadlineHotelTime ?? '23:59') ?? 9999;
      const minsB = parseHotelTimeToMinutes(b.waitDeadlineHotelTime ?? '23:59') ?? 9999;
      return minsA - minsB;
    });

    for (const booking of waiting) {
      await this.assignRoomToBooking(state, booking, rooms, allActiveBookings, hotelTime);
    }
  }

  private async assignRoomToBooking(
    state: HotelStateSnapshot,
    booking: PersistedBookingRecord,
    rooms: NormalizedRoom[],
    activeBookings: PersistedBookingRecord[],
    hotelTime: string,
  ): Promise<void> {
    const brokenRoomNumbers = new Set(Object.keys(state.brokenRoomsSince).map((k) => Number(k)));
    const selection = this.allocationService.selectBestRoom({
      booking,
      rooms,
      activeBookings,
      blockedRooms: state.blockedRooms,
      brokenRoomNumbers,
    });

    if (!selection.selectedRoom) {
      this.logger.warn({
        action: 'assign_room_deferred',
        bookingId: booking.bookingId,
        hotelTime,
        outcome: 'PENDING',
        details: {
          roomType: booking.roomType,
          stepFree: selection.preferences.stepFree,
          waitDeadline: booking.waitDeadlineHotelTime,
          reasonCount: selection.rejectionSummary.length,
        },
      });
      return;
    }

    const chosenRoom = selection.selectedRoom;
    const actionKey = `assign:${booking.bookingId}:${chosenRoom.room}`;
    const priorUncertainIdx = state.uncertainPostActions.findIndex((u) => u.key === actionKey);
    if (priorUncertainIdx !== -1) {
      // For POST /assign, we can safely verify via fresh GET /rooms whether the guest actually got the room
      const roomMatch = rooms.find(
        (r) =>
          r.assignedBookingId === booking.bookingId ||
          (r.room === chosenRoom.room && r.occupied),
      );
      if (roomMatch && roomMatch.assignedBookingId === booking.bookingId) {
        booking.assignedRoom = roomMatch.room;
        booking.status = 'checked_in';
        booking.checkedIn = true;
        booking.waitDeadlineHotelTime = null;
        state.uncertainPostActions.splice(priorUncertainIdx, 1);
        return;
      }
      if (!chosenRoom.occupied) {
        // Room is still free on the server -> safe to clear uncertain lock and attempt assignment
        state.uncertainPostActions.splice(priorUncertainIdx, 1);
      } else {
        return;
      }
    }

    const previousRoom = booking.assignedRoom;
    try {
      const res = await this.api.assignRoom({
        booking_id: booking.bookingId,
        room: chosenRoom.room,
      });

      booking.assignedRoom = chosenRoom.room;
      booking.status = 'checked_in';
      booking.checkedIn = true;
      booking.waitDeadlineHotelTime = null;

      // Update local room snapshot immediately so subsequent assignments in the same batch cannot pick this room
      chosenRoom.occupied = true;
      chosenRoom.assignedBookingId = booking.bookingId;

      if (previousRoom !== null && previousRoom !== chosenRoom.room) {
        const oldRoomObj = rooms.find((r) => r.room === previousRoom);
        if (oldRoomObj) {
          oldRoomObj.occupied = false;
          oldRoomObj.clean = false;
          oldRoomObj.assignedBookingId = null;
        }
        state.dirtyRoomsSince[String(previousRoom)] =
          state.dirtyRoomsSince[String(previousRoom)] ?? res.hotelTime ?? hotelTime;
      }

      this.logger.info({
        eventId: null,
        action: 'assign_room',
        bookingId: booking.bookingId,
        room: chosenRoom.room,
        hotelTime: res.hotelTime ?? hotelTime,
        outcome: 'SUCCESS',
        details: {
          roomTypeBooked: booking.roomType,
          roomTypeAssigned: chosenRoom.type,
          reasons: selection.topCandidates[0]?.reasons ?? [],
        },
      });
    } catch (err) {
      const errorMsg = (err as Error).message;
      const outcomeKind = (err as { outcomeKind?: string }).outcomeKind;
      if (outcomeKind === 'uncertain') {
        state.uncertainPostActions.push({
          key: actionKey,
          endpoint: '/assign',
          payload: { booking_id: booking.bookingId, room: chosenRoom.room },
          hotelTime,
          error: errorMsg,
        });
        this.logger.alert({
          action: 'assign_room',
          bookingId: booking.bookingId,
          room: chosenRoom.room,
          hotelTime,
          outcome: 'UNCERTAIN',
          error: errorMsg,
        });
      } else {
        this.logger.error({
          action: 'assign_room',
          bookingId: booking.bookingId,
          room: chosenRoom.room,
          hotelTime,
          outcome: 'FAILED',
          error: errorMsg,
        });
      }
    }
  }
}

function extractString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return null;
}

function extractNumber(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim());
  }
  return null;
}
