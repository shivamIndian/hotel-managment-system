import { NormalizedEvent, NormalizedRoom } from '../api/apiTypes.js';
import { HotelApiClient } from '../api/hotelApi.js';
import { Logger } from '../utils/logger.js';
import { HotelStateSnapshot } from '../utils/persistence.js';
import { addHotelMinutes, diffHotelMinutes, parseHotelTimeToMinutes } from '../utils/timeUtils.js';

export const MAX_CONCURRENT_CLEANERS = 2;
export const CLEANING_DURATION_MINUTES = 30;
export const CLEANING_DEADLINE_MINUTES = 240;

export class HousekeepingService {
  constructor(
    private readonly api: HotelApiClient,
    private readonly logger: Logger,
  ) {}

  /**
   * Reconciles dirty and active-cleaning state against authoritative GET /rooms data.
   */
  reconcileWithRooms(state: HotelStateSnapshot, rooms: NormalizedRoom[], hotelTime: string): void {
    for (const room of rooms) {
      const key = String(room.room);

      if (room.cleaningInProgress && !state.activeCleaningJobs[key]) {
        state.activeCleaningJobs[key] = {
          room: room.room,
          startedAtHotelTime: hotelTime,
          expectedFinishHotelTime: addHotelMinutes(hotelTime, CLEANING_DURATION_MINUTES),
        };
      }

      if (room.clean && !room.cleaningInProgress) {
        if (state.activeCleaningJobs[key]) {
          delete state.activeCleaningJobs[key];
        }
        if (state.dirtyRoomsSince[key]) {
          delete state.dirtyRoomsSince[key];
        }
        state.uncertainPostActions = state.uncertainPostActions.filter(
          (u) => !u.key.startsWith(`clean:${room.room}:`),
        );
      } else if (!room.clean && !room.occupied) {
        if (!state.dirtyRoomsSince[key]) {
          state.dirtyRoomsSince[key] = hotelTime;
        }
      }
    }
  }

  handleCleaningEvent(
    state: HotelStateSnapshot,
    event: NormalizedEvent,
    hotelTime: string,
  ): { roomCleaned: number | null } {
    const roomNum = extractRoomNumber(event.payload);
    const eventTime = event.hotelTime ?? hotelTime;

    if (event.type === 'cleaning.finished' || event.type === 'cleaning_finished' || event.type === 'room.cleaned') {
      if (roomNum !== null) {
        const key = String(roomNum);
        delete state.activeCleaningJobs[key];
        delete state.dirtyRoomsSince[key];
        state.uncertainPostActions = state.uncertainPostActions.filter(
          (u) => !u.key.startsWith(`clean:${roomNum}:`),
        );
      }
      this.logger.info({
        eventId: event.eventId,
        action: 'cleaning_finished',
        room: roomNum,
        hotelTime: eventTime,
        outcome: 'SUCCESS',
      });
      return { roomCleaned: roomNum };
    }

    if (event.type === 'room.dirty' || event.type === 'cleaning.required') {
      if (roomNum !== null) {
        const key = String(roomNum);
        state.dirtyRoomsSince[key] = state.dirtyRoomsSince[key] ?? eventTime;
        this.logger.info({
          eventId: event.eventId,
          action: 'room_marked_dirty',
          room: roomNum,
          hotelTime: eventTime,
          outcome: 'INFO',
        });
      }
    }

    return { roomCleaned: null };
  }

  /**
   * Schedules up to MAX_CONCURRENT_CLEANERS cleaning jobs, prioritizing rooms
   * closest to their 4-hour deadline and refreshing GET /rooms before starting each job.
   */
  async scheduleCleaning(
    state: HotelStateSnapshot,
    initialRooms: NormalizedRoom[],
    hotelTime: string,
  ): Promise<void> {
    this.reconcileWithRooms(state, initialRooms, hotelTime);

    let activeCount = Object.keys(state.activeCleaningJobs).length;
    if (activeCount >= MAX_CONCURRENT_CLEANERS) {
      return;
    }

    const candidates = this.prioritizeDirtyRooms(state, initialRooms, hotelTime);
    if (candidates.length === 0) {
      return;
    }

    for (const candidate of candidates) {
      if (activeCount >= MAX_CONCURRENT_CLEANERS) break;

      const key = String(candidate.room);
      if (state.activeCleaningJobs[key]) continue;

      // Refresh room state before starting a cleaning job (requirement 7C)
      const freshSnapshot = await this.api.getRooms();
      this.reconcileWithRooms(state, freshSnapshot.rooms, freshSnapshot.hotelTime);
      activeCount = Object.keys(state.activeCleaningJobs).length;
      if (activeCount >= MAX_CONCURRENT_CLEANERS) break;

      const freshRoom = freshSnapshot.rooms.find((r) => r.room === candidate.room);
      if (!freshRoom) continue;

      if (freshRoom.occupied) {
        this.logger.warn({
          action: 'clean_skipped_occupied',
          room: freshRoom.room,
          hotelTime: freshSnapshot.hotelTime,
          outcome: 'SKIPPED',
        });
        continue;
      }

      if (freshRoom.clean || freshRoom.cleaningInProgress || state.activeCleaningJobs[key]) {
        continue;
      }

      const actionKey = `clean:${freshRoom.room}:${state.dirtyRoomsSince[key] ?? freshSnapshot.hotelTime}`;
      const priorUncertainIdx = state.uncertainPostActions.findIndex((u) => u.key === actionKey);
      if (priorUncertainIdx !== -1) {
        const entry = state.uncertainPostActions[priorUncertainIdx];
        const is503 = /\b503\b/.test(entry.error);
        const minsSince = entry.hotelTime
          ? (diffHotelMinutes(entry.hotelTime, freshSnapshot.hotelTime) ?? 0)
          : 0;
        // GET /rooms shows cleaner_inside=false and clean=false: safe to recover on 503 or after 5 min
        if (is503 || minsSince >= 5) {
          state.uncertainPostActions.splice(priorUncertainIdx, 1);
        } else {
          continue;
        }
      }

      try {
        const res = await this.api.cleanRoom({ room: freshRoom.room });
        const startTime = res.hotelTime ?? freshSnapshot.hotelTime;
        state.activeCleaningJobs[key] = {
          room: freshRoom.room,
          startedAtHotelTime: startTime,
          expectedFinishHotelTime: addHotelMinutes(startTime, CLEANING_DURATION_MINUTES),
        };
        activeCount = Object.keys(state.activeCleaningJobs).length;

        this.logger.info({
          action: 'start_cleaning',
          room: freshRoom.room,
          hotelTime: startTime,
          outcome: 'SUCCESS',
          details: {
            dirtySince: state.dirtyRoomsSince[key] ?? startTime,
            expectedFinish: state.activeCleaningJobs[key].expectedFinishHotelTime,
            activeCleaners: activeCount,
          },
        });
      } catch (err) {
        const msg = (err as Error).message;
        const outcomeKind = (err as { outcomeKind?: string }).outcomeKind;
        if (outcomeKind === 'uncertain') {
          state.uncertainPostActions.push({
            key: actionKey,
            endpoint: '/clean',
            payload: { room: freshRoom.room },
            hotelTime: freshSnapshot.hotelTime,
            error: msg,
          });
          this.logger.alert({
            action: 'start_cleaning',
            room: freshRoom.room,
            hotelTime: freshSnapshot.hotelTime,
            outcome: 'UNCERTAIN',
            error: msg,
          });
        } else {
          this.logger.error({
            action: 'start_cleaning',
            room: freshRoom.room,
            hotelTime: freshSnapshot.hotelTime,
            outcome: 'FAILED',
            error: msg,
          });
        }
      }
    }
  }

  private prioritizeDirtyRooms(
    state: HotelStateSnapshot,
    rooms: NormalizedRoom[],
    hotelTime: string,
  ): NormalizedRoom[] {
    const waitingBookings = Object.values(state.bookings).filter(
      (b) => !b.cancelled && !b.checkedOut && b.assignedRoom === null && (b.status === 'arrived' || b.status === 'waiting'),
    );
    const needFloor1 = waitingBookings.some((b) => b.stepFreeRequired);
    const needFamily = waitingBookings.some((b) => b.roomType === 'family');

    const dirty = rooms.filter(
      (r) => !r.clean && !r.occupied && !r.cleaningInProgress && !state.activeCleaningJobs[String(r.room)],
    );

    dirty.sort((a, b) => {
      // Avoid starting cleaning on a broken room while repair is active on it
      const aRepairActive = a.repairInProgress ? 1 : 0;
      const bRepairActive = b.repairInProgress ? 1 : 0;
      if (aRepairActive !== bRepairActive) return aRepairActive - bRepairActive;

      const sinceA = parseHotelTimeToMinutes(state.dirtyRoomsSince[String(a.room)] ?? hotelTime) ?? 9999;
      const sinceB = parseHotelTimeToMinutes(state.dirtyRoomsSince[String(b.room)] ?? hotelTime) ?? 9999;
      const deadlineA = sinceA + CLEANING_DEADLINE_MINUTES;
      const deadlineB = sinceB + CLEANING_DEADLINE_MINUTES;

      if (deadlineA !== deadlineB) return deadlineA - deadlineB;

      // Secondary: rooms unblocking waiting guests
      const helpA = (needFloor1 && a.floor === 1 ? 1 : 0) + (needFamily && a.type === 'family' ? 1 : 0);
      const helpB = (needFloor1 && b.floor === 1 ? 1 : 0) + (needFamily && b.type === 'family' ? 1 : 0);
      if (helpA !== helpB) return helpB - helpA;

      return a.room - b.room;
    });

    return dirty;
  }
}

function extractRoomNumber(payload: Record<string, unknown>): number | null {
  for (const key of ['room', 'room_number', 'number']) {
    const val = payload[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && /^\d+$/.test(val.trim())) return Number(val.trim());
  }
  return null;
}
