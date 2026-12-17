import { NormalizedEvent, NormalizedRoom } from '../api/apiTypes.js';
import { Logger } from '../utils/logger.js';
import { HotelStateSnapshot, PersistedNoticeRecord } from '../utils/persistence.js';
import { addHotelMinutes, normalizeHotelTime } from '../utils/timeUtils.js';
import { MaintenanceService } from './maintenanceService.js';

export type NoticeActionType =
  | 'clean_room'
  | 'repair_room'
  | 'block_room'
  | 'unblock_room'
  | 'relocate_guest'
  | 'unknown';

export interface ParsedNotice {
  deadlineHotelTime: string | null;
  blockUntilHotelTime: string | null;
  rooms: number[];
  bookingIds: string[];
  actionType: NoticeActionType;
  confidence: 'high' | 'uncertain';
  urgent: boolean;
  relocateOccupied: boolean;
  alsoClean: boolean;
  explanation: string;
}

/**
 * Parses a plain-English management notice to extract deadline, affected rooms/bookings,
 * intended operation, and confidence level.
 * Never guesses on ambiguous or unsupported directives.
 */
export function parseManagementNotice(text: string, receivedAtHotelTime: string): ParsedNotice {
  const lower = text.toLowerCase();

  // 1. Extract deadline
  let deadlineHotelTime: string | null = null;
  const relMatch = lower.match(
    /\b(?:within|in)\s+(\d+)\s*(minute|minutes|min|mins|hour|hours|hr|hrs)\b/i,
  );
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const delta = unit.startsWith('h') ? amount * 60 : amount;
    deadlineHotelTime = addHotelMinutes(receivedAtHotelTime, delta);
  } else {
    const absMatch = text.match(
      /\b(?:by|before|until|deadline(?:\s+is)?|at)\s+(\d{1,2}:\d{2}(?:\s*(?:am|pm))?|\d{1,2}\s*(?:am|pm))\b/i,
    );
    if (absMatch) {
      deadlineHotelTime = normalizeHotelTime(absMatch[1]);
    } else if (/\b(immediately|asap|right\s+away|urgent(?:ly)?)\b/i.test(lower)) {
      deadlineHotelTime = addHotelMinutes(receivedAtHotelTime, 15);
    }
  }

  // 1b. Extract hold duration ("stay that way for one hour", "for 2 hours", "for 30 minutes")
  let blockUntilHotelTime: string | null = deadlineHotelTime;
  const wordNumbers: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, half: 0.5 };
  const holdMatch = lower.match(
    /\bfor\s+(one|two|three|four|\d+)\s*(hour|hours|hr|hrs|minute|minutes|min|mins)\b/i,
  );
  if (holdMatch && deadlineHotelTime) {
    const qty = wordNumbers[holdMatch[1].toLowerCase()] ?? Number(holdMatch[1]);
    const unit = holdMatch[2].toLowerCase();
    const durationMin = unit.startsWith('h') ? Math.round(qty * 60) : Math.round(qty);
    blockUntilHotelTime = addHotelMinutes(deadlineHotelTime, durationMin) ?? deadlineHotelTime;
  }

  // 2. Extract room numbers (valid hotel rooms 101-105, 201-205, 301-305, 401-405)
  const roomMatches = text.matchAll(/\b(?:room\s*#?\s*)?([1-4]0[1-5])\b/gi);
  const roomsSet = new Set<number>();
  for (const m of roomMatches) {
    roomsSet.add(Number(m[1]));
  }
  const rooms = Array.from(roomsSet);

  // 3. Extract booking IDs if explicitly mentioned
  const bookingIds: string[] = [];
  const bookingMatches = text.matchAll(/\bbooking\s*(?:id|#)?\s*[:#]?\s*([A-Za-z0-9_-]+)\b/gi);
  for (const m of bookingMatches) {
    bookingIds.push(m[1]);
  }

  const urgent = /\b(urgent|immediately|asap|priority|critical|safety|emergency|vip|inspector|inspection)\b/i.test(lower);
  const relocateOccupied = /\b(move|moved|relocate|relocated|vacate|evacuate|reassign|transfer)\b/i.test(lower);

  // 4. Detect unsupported/ambiguous directives that require human decision
  const unsupportedSignals =
    /\b(refund|compensat|approve|call\s+(?:the\s+)?(?:plumber|electrician|police|fire)|cancel\s+all|evacuate\s+(?:the\s+)?(?:hotel|building)|floor\s+[1-4]|all\s+rooms|fire\s+drill|vip\s+amenity|flowers|champagne|discount)\b/i.test(
      lower,
    );

  // 5. Classify supported deterministic operations
  const wantsUnblock = /\b(reopen|unblock|back\s+in\s+service|available\s+again|clear\s+block)\b/i.test(lower);
  const wantsBlock =
    !wantsUnblock &&
    /\b(close|block|out\s+of\s+service|do\s+not\s+assign|don't\s+assign|hold\s+room|reserve\s+for\s+vip|quarantine|shutdown|shut\s+down|must\s+be\s+empty|stay\s+empty|keep\s+empty|stay\s+that\s+way|vacant|keep\s+clear)\b/i.test(
      lower,
    );
  const wantsRepair =
    /\b(repair|fix|maintenance|broken|leak|heater|heating|air\s*conditioning|ac\b|plumbing|electrical|lock|damage|damaged)\b/i.test(
      lower,
    );
  const wantsClean =
    /\b(clean|cleaning|housekeeping|sanitize|sanitise|turnover|prepare\s+room|tidy|deep\s+clean)\b/i.test(
      lower,
    );
  const wantsRelocate =
    relocateOccupied && (rooms.length > 0 || bookingIds.length > 0);

  if (unsupportedSignals) {
    return {
      deadlineHotelTime,
      blockUntilHotelTime,
      rooms,
      bookingIds,
      actionType: 'unknown',
      confidence: 'uncertain',
      urgent,
      relocateOccupied,
      alsoClean: wantsClean,
      explanation: 'Notice involves policy, financial, external, or multi-room impact requiring human verification.',
    };
  }

  const matchedActions = [wantsUnblock, wantsBlock, wantsRepair, wantsClean, wantsRelocate].filter(Boolean).length;

  if (wantsUnblock && rooms.length > 0 && matchedActions === 1) {
    return {
      deadlineHotelTime,
      blockUntilHotelTime,
      rooms,
      bookingIds,
      actionType: 'unblock_room',
      confidence: 'high',
      urgent,
      relocateOccupied: false,
      alsoClean: false,
      explanation: `Unblock room(s) ${rooms.join(', ')}`,
    };
  }

  if (wantsBlock && rooms.length > 0) {
    return {
      deadlineHotelTime,
      blockUntilHotelTime,
      rooms,
      bookingIds,
      actionType: 'block_room',
      confidence: 'high',
      urgent,
      relocateOccupied,
      alsoClean: wantsClean,
      explanation: `Block room(s) ${rooms.join(', ')}${relocateOccupied ? ', relocate occupied guest(s)' : ''}${wantsClean ? ', and ensure clean' : ''}`,
    };
  }

  if (wantsRelocate && !wantsBlock && !wantsRepair && !wantsClean) {
    return {
      deadlineHotelTime,
      blockUntilHotelTime,
      rooms,
      bookingIds,
      actionType: 'relocate_guest',
      confidence: 'high',
      urgent,
      relocateOccupied: true,
      alsoClean: false,
      explanation: `Relocate guest for ${rooms.length > 0 ? `room(s) ${rooms.join(', ')}` : `booking(s) ${bookingIds.join(', ')}`}`,
    };
  }

  if (wantsRepair && rooms.length > 0 && !wantsClean) {
    return {
      deadlineHotelTime,
      blockUntilHotelTime,
      rooms,
      bookingIds,
      actionType: 'repair_room',
      confidence: 'high',
      urgent: true,
      relocateOccupied,
      alsoClean: false,
      explanation: `Schedule priority repair for room(s) ${rooms.join(', ')}`,
    };
  }

  if (wantsClean && rooms.length > 0 && !wantsRepair) {
    return {
      deadlineHotelTime,
      blockUntilHotelTime,
      rooms,
      bookingIds,
      actionType: 'clean_room',
      confidence: 'high',
      urgent,
      relocateOccupied: false,
      alsoClean: true,
      explanation: `Schedule cleaning for room(s) ${rooms.join(', ')}`,
    };
  }

  return {
    deadlineHotelTime,
    blockUntilHotelTime,
    rooms,
    bookingIds,
    actionType: 'unknown',
    confidence: 'uncertain',
    urgent,
    relocateOccupied,
    alsoClean: wantsClean,
    explanation: 'Could not deterministically map notice to a single safe API operation.',
  };
}

export class NoticeService {
  constructor(
    private readonly maintenanceService: MaintenanceService,
    private readonly logger: Logger,
  ) {}

  handleNoticeEvent(
    state: HotelStateSnapshot,
    event: NormalizedEvent,
    rooms: NormalizedRoom[],
    hotelTime: string,
  ): { triggerAllocation: boolean; triggerHousekeeping: boolean; triggerMaintenance: boolean } {
    const p = event.payload;
    const text = extractString(p, ['text', 'notice', 'message', 'body', 'content', 'description']) ?? '';
    const noticeId = extractString(p, ['notice_id', 'id']) ?? event.eventId;
    const receivedAt = event.hotelTime ?? hotelTime;

    if (!text) {
      this.logger.alert({
        eventId: event.eventId,
        action: 'notice_empty',
        hotelTime: receivedAt,
        outcome: 'UNCERTAIN',
        error: 'Management notice event had empty text; inspect raw payload.',
      });
      return { triggerAllocation: false, triggerHousekeeping: false, triggerMaintenance: false };
    }

    if (state.notices[noticeId]) {
      return { triggerAllocation: false, triggerHousekeeping: false, triggerMaintenance: false };
    }

    const parsed = parseManagementNotice(text, receivedAt);
    const explicitDeadline = extractString(p, ['deadline', 'due_at', 'by']);
    const deadlineHotelTime = explicitDeadline
      ? normalizeHotelTime(explicitDeadline)
      : parsed.deadlineHotelTime;

    // Prominent terminal banner for every incoming management notice
    console.log('\n============================================================');
    console.log(`[MANAGEMENT NOTICE] id=${noticeId} event=${event.eventId} time=${receivedAt}`);
    console.log(`TEXT: ${text}`);
    console.log(`PARSED: action=${parsed.actionType} confidence=${parsed.confidence} deadline=${deadlineHotelTime ?? 'none'} rooms=${parsed.rooms.join(',') || 'none'}`);
    console.log('============================================================\n');

    const record: PersistedNoticeRecord = {
      noticeId,
      eventId: event.eventId,
      text,
      receivedAtHotelTime: receivedAt,
      deadlineHotelTime,
      status: 'pending',
      interpretation: parsed.explanation,
      actionsTaken: [],
    };

    if (parsed.confidence !== 'high' || parsed.actionType === 'unknown') {
      record.status = 'needs_human';
      state.notices[noticeId] = record;
      this.logger.alert({
        eventId: event.eventId,
        action: 'notice_requires_operator',
        hotelTime: receivedAt,
        outcome: 'UNCERTAIN',
        error: `Ambiguous/unsupported notice "${text}". Use CLI command (ack ${noticeId}, block <room>, clean <room>, repair <room>, assign <bookingId> <room>) or operator-actions.json.`,
        details: { noticeId, deadlineHotelTime },
      });
      return { triggerAllocation: false, triggerHousekeeping: false, triggerMaintenance: false };
    }

    let triggerAllocation = false;
    let triggerHousekeeping = false;
    let triggerMaintenance = false;

    switch (parsed.actionType) {
      case 'clean_room': {
        for (const roomNum of parsed.rooms) {
          const roomObj = rooms.find((r) => r.room === roomNum);
          if (roomObj?.occupied) {
            record.status = 'needs_human';
            record.error = `Cannot clean occupied room ${roomNum}`;
            this.logger.alert({
              eventId: event.eventId,
              action: 'notice_clean_occupied_room',
              room: roomNum,
              hotelTime: receivedAt,
              outcome: 'UNCERTAIN',
              error: `Notice asks to clean room ${roomNum}, which is currently occupied.`,
            });
          } else {
            state.dirtyRoomsSince[String(roomNum)] = state.dirtyRoomsSince[String(roomNum)] ?? receivedAt;
            record.actionsTaken?.push(`Queued room ${roomNum} for cleaning`);
            triggerHousekeeping = true;
          }
        }
        if (record.status !== 'needs_human') {
          record.status = 'executed';
        }
        break;
      }

      case 'repair_room': {
        for (const roomNum of parsed.rooms) {
          this.maintenanceService.reportBrokenRoom(state, {
            room: roomNum,
            hotelTime: receivedAt,
            urgent: true,
            reason: `Management notice ${noticeId}: ${text}`,
            source: 'notice',
          });
          record.actionsTaken?.push(`Queued room ${roomNum} for urgent repair`);
          triggerMaintenance = true;
        }
        record.status = 'executed';
        break;
      }

      case 'block_room': {
        for (const roomNum of parsed.rooms) {
          state.blockedRooms[String(roomNum)] = {
            reason: `Notice ${noticeId}: ${text}`,
            untilHotelTime: parsed.blockUntilHotelTime ?? deadlineHotelTime,
          };
          record.actionsTaken?.push(
            `Blocked room ${roomNum} until ${parsed.blockUntilHotelTime ?? deadlineHotelTime ?? 'further notice'}`,
          );

          const roomObj = rooms.find((r) => r.room === roomNum);
          const assignedBooking = Object.values(state.bookings).find(
            (b) => !b.cancelled && !b.checkedOut && b.assignedRoom === roomNum,
          );
          const isOccupied = Boolean(roomObj?.occupied || assignedBooking);

          if (isOccupied) {
            if (parsed.relocateOccupied) {
              if (assignedBooking) {
                record.actionsTaken?.push(
                  `Triggered relocation for booking ${assignedBooking.bookingId} from room ${roomNum}`,
                );
              } else {
                record.actionsTaken?.push(`Room ${roomNum} occupied; flagged for relocation check`);
              }
              triggerAllocation = true;
              if (parsed.alsoClean) {
                triggerHousekeeping = true;
              }
            } else {
              record.status = 'needs_human';
              this.logger.alert({
                eventId: event.eventId,
                action: 'notice_block_occupied_room',
                room: roomNum,
                hotelTime: receivedAt,
                outcome: 'UNCERTAIN',
                error: `Room ${roomNum} was blocked per notice, but is currently occupied and notice did not explicitly instruct moving the guest. Confirm via operator CLI if guest should be relocated.`,
              });
            }
          } else if (parsed.alsoClean && roomObj && !roomObj.clean) {
            state.dirtyRoomsSince[String(roomNum)] = state.dirtyRoomsSince[String(roomNum)] ?? receivedAt;
            record.actionsTaken?.push(`Queued room ${roomNum} for cleaning`);
            triggerHousekeeping = true;
          }
        }
        if (record.status !== 'needs_human') {
          record.status = 'executed';
        }
        break;
      }

      case 'unblock_room': {
        for (const roomNum of parsed.rooms) {
          delete state.blockedRooms[String(roomNum)];
          record.actionsTaken?.push(`Unblocked room ${roomNum}`);
        }
        triggerAllocation = true;
        record.status = 'executed';
        break;
      }

      case 'relocate_guest': {
        let movedAny = false;
        for (const roomNum of parsed.rooms) {
          const booking = Object.values(state.bookings).find(
            (b) => !b.cancelled && !b.checkedOut && b.assignedRoom === roomNum,
          );
          if (booking) {
            // Block old room temporarily so allocation picks a different suitable room
            state.blockedRooms[String(roomNum)] = {
              reason: `Relocation requested by notice ${noticeId}`,
              untilHotelTime: null,
            };
            record.actionsTaken?.push(`Flagged booking ${booking.bookingId} in room ${roomNum} for relocation`);
            triggerAllocation = true;
            movedAny = true;
          }
        }
        for (const bId of parsed.bookingIds) {
          const booking = state.bookings[bId];
          if (booking && booking.assignedRoom !== null) {
            state.blockedRooms[String(booking.assignedRoom)] = {
              reason: `Relocation requested by notice ${noticeId}`,
              untilHotelTime: null,
            };
            record.actionsTaken?.push(`Flagged booking ${bId} for relocation`);
            triggerAllocation = true;
            movedAny = true;
          }
        }
        if (!movedAny) {
          record.status = 'needs_human';
          this.logger.alert({
            eventId: event.eventId,
            action: 'notice_relocate_not_found',
            hotelTime: receivedAt,
            outcome: 'UNCERTAIN',
            error: `Could not locate active booking for relocation notice: "${text}"`,
          });
        } else {
          record.status = 'executed';
        }
        break;
      }
    }

    state.notices[noticeId] = record;
    this.logger.info({
      eventId: event.eventId,
      action: `notice_${parsed.actionType}`,
      hotelTime: receivedAt,
      outcome: record.status === 'executed' ? 'SUCCESS' : 'UNCERTAIN',
      details: {
        noticeId,
        deadlineHotelTime,
        actionsTaken: record.actionsTaken,
      },
    });

    return { triggerAllocation, triggerHousekeeping, triggerMaintenance };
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
