import { NormalizedEvent, NormalizedRoom } from '../api/apiTypes.js';
import { HotelApiClient } from '../api/hotelApi.js';
import { Logger } from '../utils/logger.js';
import { HotelStateSnapshot } from '../utils/persistence.js';
import { addHotelMinutes, diffHotelMinutes, parseHotelTimeToMinutes } from '../utils/timeUtils.js';

export const MAX_CONCURRENT_REPAIRS = 1;
export const REPAIR_DURATION_MINUTES = 45;
export const REPAIR_DEADLINE_MINUTES = 120;

export class MaintenanceService {
  constructor(
    private readonly api: HotelApiClient,
    private readonly logger: Logger,
  ) {}

  reconcileWithRooms(state: HotelStateSnapshot, rooms: NormalizedRoom[], hotelTime: string): void {
    for (const room of rooms) {
      const key = String(room.room);

      if (room.repairInProgress && !state.activeRepairJobs[key]) {
        state.activeRepairJobs[key] = {
          room: room.room,
          startedAtHotelTime: hotelTime,
          expectedFinishHotelTime: addHotelMinutes(hotelTime, REPAIR_DURATION_MINUTES),
        };
      }

      const hadActiveRepair = Boolean(state.activeRepairJobs[key]);
      if (!room.broken && !room.repairInProgress) {
        if (hadActiveRepair) {
          delete state.activeRepairJobs[key];
          delete state.brokenRoomsSince[key];
        } else if (state.brokenRoomsSince[key]?.source === 'rooms') {
          delete state.brokenRoomsSince[key];
        }
      } else if (room.broken && !state.brokenRoomsSince[key]) {
        state.brokenRoomsSince[key] = {
          since: hotelTime,
          urgent: room.occupied,
          reason: 'Reported broken in GET /rooms',
          source: 'rooms',
        };
      }
    }
  }

  reportBrokenRoom(
    state: HotelStateSnapshot,
    params: {
      room: number;
      hotelTime: string;
      urgent?: boolean;
      reason?: string;
      source?: 'rooms' | 'event' | 'message' | 'notice';
    },
  ): void {
    const key = String(params.room);
    const existing = state.brokenRoomsSince[key];
    if (!existing) {
      state.brokenRoomsSince[key] = {
        since: params.hotelTime,
        urgent: Boolean(params.urgent),
        reason: params.reason,
        source: params.source ?? 'event',
      };
    } else {
      if (params.urgent && !existing.urgent) {
        existing.urgent = true;
      }
      if (params.source && params.source !== 'rooms') {
        existing.source = params.source;
      }
      if (params.reason && !existing.reason?.includes(params.reason)) {
        existing.reason = `${existing.reason ?? ''} | ${params.reason}`.replace(/^\s*\|\s*/, '').trim();
      }
    }
  }

  handleMaintenanceEvent(
    state: HotelStateSnapshot,
    event: NormalizedEvent,
    hotelTime: string,
  ): { roomRepaired: number | null; roomBroken: number | null } {
    const roomNum = extractRoomNumber(event.payload);
    const eventTime = event.hotelTime ?? hotelTime;

    if (event.type === 'repair.finished' || event.type === 'repair_finished' || event.type === 'room.repaired') {
      if (roomNum !== null) {
        const key = String(roomNum);
        delete state.activeRepairJobs[key];
        delete state.brokenRoomsSince[key];
        state.uncertainPostActions = state.uncertainPostActions.filter(
          (u) => !u.key.startsWith(`repair:${roomNum}:`),
        );
      }
      this.logger.info({
        eventId: event.eventId,
        action: 'repair_finished',
        room: roomNum,
        hotelTime: eventTime,
        outcome: 'SUCCESS',
      });
      return { roomRepaired: roomNum, roomBroken: null };
    }

    if (
      event.type === 'room.broken' ||
      event.type === 'maintenance.required' ||
      event.type === 'repair.requested' ||
      event.type === 'room.issue' ||
      event.type === 'issue.reported'
    ) {
      if (roomNum !== null) {
        const description =
          typeof event.payload.description === 'string'
            ? event.payload.description
            : typeof event.payload.reason === 'string'
              ? event.payload.reason
              : event.type;
        const urgent = Boolean(
          event.payload.urgent || /leak|flood|fire|smoke|gas|lock|electric|safety|occupied/i.test(description),
        );
        this.reportBrokenRoom(state, {
          room: roomNum,
          hotelTime: eventTime,
          urgent,
          reason: description,
        });
        this.logger.warn({
          eventId: event.eventId,
          action: 'room_broken_reported',
          room: roomNum,
          hotelTime: eventTime,
          outcome: 'INFO',
          details: { urgent, reason: description },
        });
      }
      return { roomRepaired: null, roomBroken: roomNum };
    }

    return { roomRepaired: null, roomBroken: null };
  }

  async scheduleRepairs(
    state: HotelStateSnapshot,
    initialRooms: NormalizedRoom[],
    hotelTime: string,
  ): Promise<void> {
    this.reconcileWithRooms(state, initialRooms, hotelTime);

    let activeCount = Object.keys(state.activeRepairJobs).length;
    if (activeCount >= MAX_CONCURRENT_REPAIRS) {
      return;
    }

    const candidates = this.prioritizeBrokenRooms(state, initialRooms, hotelTime);
    if (candidates.length === 0) {
      return;
    }

    for (const candidate of candidates) {
      if (activeCount >= MAX_CONCURRENT_REPAIRS) break;

      const key = String(candidate.room);
      if (state.activeRepairJobs[key]) continue;

      const freshSnapshot = await this.api.getRooms();
      this.reconcileWithRooms(state, freshSnapshot.rooms, freshSnapshot.hotelTime);
      activeCount = Object.keys(state.activeRepairJobs).length;
      if (activeCount >= MAX_CONCURRENT_REPAIRS) break;

      const freshRoom = freshSnapshot.rooms.find((r) => r.room === candidate.room);
      // Allow starting repair if freshRoom says broken OR if an event/message flagged brokenRoomsSince[key]
      const brokenTracked = Boolean(state.brokenRoomsSince[key]);
      if (!freshRoom || (!freshRoom.broken && !brokenTracked)) continue;
      if (freshRoom.repairInProgress || state.activeRepairJobs[key]) continue;

      const actionKey = `repair:${freshRoom.room}:${state.brokenRoomsSince[key]?.since ?? freshSnapshot.hotelTime}`;
      const priorUncertainIdx = state.uncertainPostActions.findIndex((u) => u.key === actionKey);
      if (priorUncertainIdx !== -1) {
        const entry = state.uncertainPostActions[priorUncertainIdx];
        const is503 = /\b503\b/.test(entry.error);
        const minsSince = entry.hotelTime
          ? (diffHotelMinutes(entry.hotelTime, freshSnapshot.hotelTime) ?? 0)
          : 0;
        if (is503 && minsSince >= 1) {
          // HTTP 503 Service Unavailable did not execute the repair; safe to retry once on next tick
          state.uncertainPostActions.splice(priorUncertainIdx, 1);
        } else {
          continue;
        }
      }

      try {
        const res = await this.api.repairRoom({ room: freshRoom.room });
        const startTime = res.hotelTime ?? freshSnapshot.hotelTime;
        state.activeRepairJobs[key] = {
          room: freshRoom.room,
          startedAtHotelTime: startTime,
          expectedFinishHotelTime: addHotelMinutes(startTime, REPAIR_DURATION_MINUTES),
        };
        activeCount = Object.keys(state.activeRepairJobs).length;

        this.logger.info({
          action: 'start_repair',
          room: freshRoom.room,
          hotelTime: startTime,
          outcome: 'SUCCESS',
          details: {
            urgent: state.brokenRoomsSince[key]?.urgent ?? freshRoom.occupied,
            since: state.brokenRoomsSince[key]?.since ?? startTime,
            expectedFinish: state.activeRepairJobs[key].expectedFinishHotelTime,
          },
        });
      } catch (err) {
        const msg = (err as Error).message;
        const outcomeKind = (err as { outcomeKind?: string }).outcomeKind;
        if (outcomeKind === 'uncertain') {
          state.uncertainPostActions.push({
            key: actionKey,
            endpoint: '/repair',
            payload: { room: freshRoom.room },
            hotelTime: freshSnapshot.hotelTime,
            error: msg,
          });
          this.logger.alert({
            action: 'start_repair',
            room: freshRoom.room,
            hotelTime: freshSnapshot.hotelTime,
            outcome: 'UNCERTAIN',
            error: msg,
          });
        } else {
          this.logger.error({
            action: 'start_repair',
            room: freshRoom.room,
            hotelTime: freshSnapshot.hotelTime,
            outcome: 'FAILED',
            error: msg,
          });
        }
      }
    }
  }

  private prioritizeBrokenRooms(
    state: HotelStateSnapshot,
    rooms: NormalizedRoom[],
    hotelTime: string,
  ): NormalizedRoom[] {
    const broken = rooms.filter((r) => {
      const key = String(r.room);
      const isBroken = r.broken || Boolean(state.brokenRoomsSince[key]);
      return isBroken && !r.repairInProgress && !state.activeRepairJobs[key];
    });

    broken.sort((a, b) => {
      const recA = state.brokenRoomsSince[String(a.room)];
      const recB = state.brokenRoomsSince[String(b.room)];

      // Urgent guest-impacting issues (occupied room or safety-related) go first
      const urgentA = recA?.urgent || a.occupied ? 1 : 0;
      const urgentB = recB?.urgent || b.occupied ? 1 : 0;
      if (urgentA !== urgentB) return urgentB - urgentA;

      const sinceA = parseHotelTimeToMinutes(recA?.since ?? hotelTime) ?? 9999;
      const sinceB = parseHotelTimeToMinutes(recB?.since ?? hotelTime) ?? 9999;
      if (sinceA !== sinceB) return sinceA - sinceB;

      return a.room - b.room;
    });

    return broken;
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
