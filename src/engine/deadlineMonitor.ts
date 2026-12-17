import { Logger } from '../utils/logger.js';
import { HotelStateSnapshot } from '../utils/persistence.js';
import { addHotelMinutes, diffHotelMinutes } from '../utils/timeUtils.js';
import { CLEANING_DEADLINE_MINUTES } from '../services/housekeepingService.js';
import { REPAIR_DEADLINE_MINUTES } from '../services/maintenanceService.js';

export class DeadlineMonitor {
  private readonly alertedKeys = new Set<string>();

  constructor(private readonly logger: Logger) {}

  /**
   * Checks all active SLA deadlines and expires temporary room blocks whose `untilHotelTime` passed.
   */
  evaluate(state: HotelStateSnapshot, hotelTime: string): { expiredBlocksCount: number } {
    let expiredBlocksCount = 0;

    // 1. Expire timed room blocks
    for (const [roomKey, block] of Object.entries(state.blockedRooms)) {
      if (block.untilHotelTime) {
        const rem = diffHotelMinutes(hotelTime, block.untilHotelTime);
        if (rem !== null && rem <= 0) {
          delete state.blockedRooms[roomKey];
          expiredBlocksCount++;
          this.logger.info({
            action: 'room_block_expired',
            room: Number(roomKey),
            hotelTime,
            outcome: 'SUCCESS',
            details: { reason: block.reason, untilHotelTime: block.untilHotelTime },
          });
        }
      }
    }

    // 2. Waiting guests (30-min wait limit)
    for (const booking of Object.values(state.bookings)) {
      if (booking.cancelled || booking.checkedOut || booking.assignedRoom !== null) continue;
      if (!booking.waitDeadlineHotelTime) continue;

      const rem = diffHotelMinutes(hotelTime, booking.waitDeadlineHotelTime);
      if (rem !== null && rem <= 10) {
        this.emitOnce(
          `guest_wait:${booking.bookingId}:${rem <= 0 ? 'breach' : 'warn'}`,
          rem <= 0 ? 'ERROR' : 'WARN',
          {
            action: 'deadline_guest_waiting',
            bookingId: booking.bookingId,
            hotelTime,
            outcome: 'PENDING',
            error:
              rem <= 0
                ? `Guest wait deadline (${booking.waitDeadlineHotelTime}) reached/exceeded`
                : `Guest has only ${rem} hotel minutes left before leaving`,
          },
        );
      }
    }

    // 3. Dirty rooms (4-hour limit)
    for (const [roomKey, dirtySince] of Object.entries(state.dirtyRoomsSince)) {
      if (state.activeCleaningJobs[roomKey]) continue;
      const deadline = addHotelMinutes(dirtySince, CLEANING_DEADLINE_MINUTES);
      if (!deadline) continue;
      const rem = diffHotelMinutes(hotelTime, deadline);
      if (rem !== null && rem <= 30) {
        this.emitOnce(
          `clean:${roomKey}:${dirtySince}:${rem <= 0 ? 'breach' : 'warn'}`,
          rem <= 0 ? 'ERROR' : 'WARN',
          {
            action: 'deadline_cleaning',
            room: Number(roomKey),
            hotelTime,
            outcome: 'PENDING',
            error:
              rem <= 0
                ? `Room ${roomKey} exceeded 4-hour cleaning deadline (${deadline})`
                : `Room ${roomKey} has ${rem} min until 4-hour cleaning deadline (${deadline})`,
          },
        );
      }
    }

    // 4. Broken rooms (2-hour repair response limit)
    for (const [roomKey, broken] of Object.entries(state.brokenRoomsSince)) {
      if (state.activeRepairJobs[roomKey]) continue;
      const deadline = addHotelMinutes(broken.since, REPAIR_DEADLINE_MINUTES);
      if (!deadline) continue;
      const rem = diffHotelMinutes(hotelTime, deadline);
      if (rem !== null && rem <= 20) {
        this.emitOnce(
          `repair:${roomKey}:${broken.since}:${rem <= 0 ? 'breach' : 'warn'}`,
          rem <= 0 ? 'ERROR' : 'WARN',
          {
            action: 'deadline_repair',
            room: Number(roomKey),
            hotelTime,
            outcome: 'PENDING',
            error:
              rem <= 0
                ? `Room ${roomKey} exceeded 2-hour repair deadline (${deadline})`
                : `Room ${roomKey} has ${rem} min until 2-hour repair deadline (${deadline})`,
          },
        );
      }
    }

    // 5. Pending guest messages
    for (const msg of Object.values(state.messages)) {
      if (msg.status !== 'pending' || !msg.deadlineHotelTime) continue;
      const rem = diffHotelMinutes(hotelTime, msg.deadlineHotelTime);
      if (rem !== null && rem <= 15) {
        this.emitOnce(
          `msg:${msg.messageId}:${rem <= 0 ? 'breach' : 'warn'}`,
          rem <= 0 ? 'ALERT' : 'WARN',
          {
            action: 'deadline_guest_message',
            bookingId: msg.bookingId ?? null,
            room: msg.room ?? null,
            hotelTime,
            outcome: 'PENDING',
            error: `Message ${msg.messageId} reply deadline ${msg.deadlineHotelTime} (${rem} min remaining)`,
          },
        );
      }
    }

    // 6. Pending/needs_human management notices
    for (const notice of Object.values(state.notices)) {
      if (notice.status !== 'pending' && notice.status !== 'needs_human') continue;
      if (!notice.deadlineHotelTime) continue;
      const rem = diffHotelMinutes(hotelTime, notice.deadlineHotelTime);
      if (rem !== null && rem <= 15) {
        this.emitOnce(
          `notice:${notice.noticeId}:${rem <= 0 ? 'breach' : 'warn'}`,
          'ALERT',
          {
            action: 'deadline_management_notice',
            hotelTime,
            outcome: 'PENDING',
            error: `Notice ${notice.noticeId} deadline ${notice.deadlineHotelTime} (${rem} min remaining): "${notice.text}"`,
          },
        );
      }
    }

    return { expiredBlocksCount };
  }

  private emitOnce(
    key: string,
    level: 'WARN' | 'ERROR' | 'ALERT',
    ctx: Parameters<Logger['log']>[1],
  ): void {
    if (this.alertedKeys.has(key)) return;
    this.alertedKeys.add(key);
    this.logger.log(level, ctx);
  }
}
