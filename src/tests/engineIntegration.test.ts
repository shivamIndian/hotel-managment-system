import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AssignRequest,
  CleanRequest,
  NormalizedBooking,
  NormalizedEvent,
  NormalizedRoom,
  RepairRequest,
  ReplyRequest,
  deriveRoomMetadata,
} from '../api/apiTypes.js';
import { HotelApiClient, PostResult } from '../api/hotelApi.js';
import { RateLimiter } from '../api/rateLimiter.js';
import { HotelEngine } from '../engine/hotelEngine.js';
import { Logger } from '../utils/logger.js';
import { StatePersistence } from '../utils/persistence.js';
import { addHotelMinutes, diffHotelMinutes, parseHotelTimeToMinutes } from '../utils/timeUtils.js';

function buildAllRooms(): NormalizedRoom[] {
  const list: NormalizedRoom[] = [];
  for (const f of [1, 2, 3, 4]) {
    for (const u of [1, 2, 3, 4, 5]) {
      const num = f * 100 + u;
      const meta = deriveRoomMetadata(num);
      list.push({
        room: num,
        floor: meta.floor,
        type: meta.type,
        clean: true,
        occupied: false,
        broken: false,
        cleaningInProgress: false,
        repairInProgress: false,
        assignedBookingId: null,
        attributesText: '',
        raw: {},
      });
    }
  }
  return list;
}

describe('HotelEngine end-to-end simulation & core utilities', () => {
  it('parses and calculates hotel time accurately', () => {
    expect(parseHotelTimeToMinutes('06:00')).toBe(360);
    expect(parseHotelTimeToMinutes('2026-12-17T14:30:00Z')).toBe(870);
    expect(addHotelMinutes('21:45', 30)).toBe('22:15');
    expect(diffHotelMinutes('08:15', '08:45')).toBe(30);
  });

  it('enforces RateLimiter below maxRequestsPerSecond', async () => {
    const limiter = new RateLimiter(4);
    const timestamps: number[] = [];
    await Promise.all(
      Array.from({ length: 5 }, () =>
        limiter.schedule(async () => {
          timestamps.push(Date.now());
        }),
      ),
    );
    // 5th call cannot happen inside the first ~950ms window when limit is 4 req/s
    expect(timestamps[4] - timestamps[0]).toBeGreaterThanOrEqual(900);
  });

  it('orchestrates a simulated hotel day with stale bookings, events, cleaning, repair, and replies', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-sim-'));
    const stateFile = path.join(tmpDir, 'state.json');
    const opFile = path.join(tmpDir, 'operator.json');

    let tickIndex = 0;
    const rooms = buildAllRooms();
    const assignedCalls: AssignRequest[] = [];
    const cleanCalls: CleanRequest[] = [];
    const repairCalls: RepairRequest[] = [];
    const replyCalls: ReplyRequest[] = [];

    const eventsTimeline: NormalizedEvent[][] = [
      // Tick 0 @ 08:00: new booking, arrival (step-free), and safety+room message
      [
        {
          eventId: '1',
          type: 'booking.created',
          hotelTime: '08:00',
          payload: {
            booking_id: 'B100',
            room_type: 'single',
            comments: 'Wheelchair user, step-free required',
          },
          raw: {},
        },
        {
          eventId: '2',
          type: 'guest.arrived',
          hotelTime: '08:05',
          payload: { booking_id: 'B100' },
          raw: {},
        },
        {
          eventId: '3',
          type: 'guest.message',
          hotelTime: '08:06',
          payload: {
            message_id: 'M100',
            booking_id: 'B100',
            text: 'The lock on room 203 is broken and unsafe! Also I want a refund.',
            room: 203,
          },
          raw: {},
        },
      ],
      // Tick 1 @ 10:00: guest checks out of 101 -> becomes dirty -> cleaning starts
      [
        {
          eventId: '4',
          type: 'guest.checked_out',
          hotelTime: '10:00',
          payload: { booking_id: 'B100', room: 101 },
          raw: {},
        },
      ],
      // Tick 2 @ 22:00: day finished
      [
        {
          eventId: '5',
          type: 'cleaning.finished',
          hotelTime: '10:30',
          payload: { room: 101 },
          raw: {},
        },
      ],
    ];

    const times = ['08:06', '10:00', '22:00'];

    const mockApi: HotelApiClient = {
      async getStatus() {
        const t = times[Math.min(tickIndex, times.length - 1)];
        return {
          hotelTime: t,
          dayFinished: tickIndex >= 2,
          statusText: tickIndex >= 2 ? 'finished' : 'running',
          raw: { hotel_time: t },
        };
      },
      async getRooms() {
        const t = times[Math.min(tickIndex, times.length - 1)];
        return { hotelTime: t, rooms: rooms.map((r) => ({ ...r })) };
      },
      async getBookings(): Promise<{ hotelTime: string; bookings: NormalizedBooking[] }> {
        const t = times[Math.min(tickIndex, times.length - 1)];
        // Simulate stale booking report still showing B100 un-checked-out on tick 1
        return {
          hotelTime: t,
          bookings: [
            {
              bookingId: 'B100',
              guestName: 'Ada',
              roomType: 'single',
              comments: 'Wheelchair user, step-free required',
              status: 'confirmed',
              assignedRoom: null,
              arrivalTime: '08:05',
              checkoutTime: null,
              checkedIn: false,
              checkedOut: false,
              cancelled: false,
              raw: {},
            },
          ],
        };
      },
      async getEvents(after) {
        const t = times[Math.min(tickIndex, times.length - 1)];
        const batch = Number(after) === 0 ? eventsTimeline[0] : tickIndex === 1 && Number(after) === 3 ? eventsTimeline[1] : tickIndex >= 2 && Number(after) === 4 ? eventsTimeline[2] : [];
        return {
          hotelTime: t,
          events: batch,
          nextCursor: batch.length > 0 ? batch[batch.length - 1].eventId : null,
          raw: {},
        };
      },
      async getRawSnapshot() {
        return { status: {}, rooms: {}, bookings: {}, events: {} };
      },
      async assignRoom(payload): Promise<PostResult> {
        assignedCalls.push(payload);
        const r = rooms.find((rm) => rm.room === payload.room);
        if (r) {
          r.occupied = true;
          r.assignedBookingId = String(payload.booking_id);
        }
        return { ok: true, hotelTime: '08:06', data: {} };
      },
      async cleanRoom(payload): Promise<PostResult> {
        cleanCalls.push(payload);
        const r = rooms.find((rm) => rm.room === payload.room);
        if (r) r.cleaningInProgress = true;
        return { ok: true, hotelTime: '10:00', data: {} };
      },
      async repairRoom(payload): Promise<PostResult> {
        repairCalls.push(payload);
        const r = rooms.find((rm) => rm.room === payload.room);
        if (r) r.repairInProgress = true;
        return { ok: true, hotelTime: '08:06', data: {} };
      },
      async replyMessage(payload): Promise<PostResult> {
        replyCalls.push(payload);
        return { ok: true, hotelTime: '08:06', data: {} };
      },
    };

    const logger = new Logger();
    const persistence = new StatePersistence(stateFile);
    const engine = new HotelEngine(mockApi, persistence, logger, {
      pollIntervalMs: 500,
      operatorActionFile: opFile,
      enableInteractiveCli: false,
    });

    // Tick 0: assigns floor 1 room (101), replies with safety+refund+room_problem + escalate=true, starts repair on 203
    const res0 = await engine.runSingleTick();
    expect(res0.stop).toBe(false);
    expect(assignedCalls).toEqual([{ booking_id: 'B100', room: 101 }]);
    expect(replyCalls).toHaveLength(1);
    expect(replyCalls[0].escalate).toBe(true);
    expect(replyCalls[0].topics).toEqual(expect.arrayContaining(['safety', 'refund', 'room_problem']));
    expect(repairCalls).toEqual([{ room: 203 }]);

    // Simulate checkout room becoming dirty & unoccupied before tick 1
    tickIndex = 1;
    const room101 = rooms.find((r) => r.room === 101)!;
    room101.occupied = false;
    room101.clean = false;
    room101.assignedBookingId = null;

    const res1 = await engine.runSingleTick();
    expect(res1.stop).toBe(false);
    expect(cleanCalls).toEqual([{ room: 101 }]);
    // Stale booking report on tick 1 must NOT revert B100 back from checked_out
    expect(engine.getState().bookings['B100'].checkedOut).toBe(true);

    // Tick 2: day finishes cleanly
    tickIndex = 2;
    const res2 = await engine.runSingleTick();
    expect(res2.stop).toBe(true);

    const saved = persistence.load();
    expect(saved.lastEventCursor).toBe('5');
    expect(saved.repliedMessageIds).toEqual(['M100']);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
