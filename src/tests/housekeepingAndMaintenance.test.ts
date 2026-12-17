import { describe, expect, it, vi } from 'vitest';
import { NormalizedRoom, deriveRoomMetadata } from '../api/apiTypes.js';
import { HotelApiClient } from '../api/hotelApi.js';
import { HousekeepingService } from '../services/housekeepingService.js';
import { MaintenanceService } from '../services/maintenanceService.js';
import { Logger } from '../utils/logger.js';
import { createEmptyState } from '../utils/persistence.js';

function makeRoom(room: number, overrides: Partial<NormalizedRoom> = {}): NormalizedRoom {
  const { floor, type } = deriveRoomMetadata(room);
  return {
    room,
    floor,
    type,
    clean: true,
    occupied: false,
    broken: false,
    cleaningInProgress: false,
    repairInProgress: false,
    assignedBookingId: null,
    attributesText: '',
    raw: {},
    ...overrides,
  };
}

describe('HousekeepingService & MaintenanceService', () => {
  const logger = new Logger();

  it('enforces max 2 concurrent cleaning jobs, skips occupied rooms, and prioritizes oldest dirty rooms', async () => {
    const rooms = [
      makeRoom(101, { clean: false, occupied: true }), // occupied -> NEVER clean
      makeRoom(102, { clean: false }), // dirty since 09:00
      makeRoom(201, { clean: false }), // dirty since 07:30 -> earliest deadline
      makeRoom(202, { clean: false }), // dirty since 08:00 -> second earliest
    ];

    const cleanRoomMock = vi.fn().mockResolvedValue({ ok: true, hotelTime: '10:00', data: {} });
    const api = {
      getRooms: vi.fn().mockResolvedValue({ hotelTime: '10:00', rooms }),
      cleanRoom: cleanRoomMock,
    } as unknown as HotelApiClient;

    const svc = new HousekeepingService(api, logger);
    const state = createEmptyState();
    state.dirtyRoomsSince = {
      '101': '07:00',
      '102': '09:00',
      '201': '07:30',
      '202': '08:00',
    };

    await svc.scheduleCleaning(state, rooms, '10:00');

    expect(cleanRoomMock).toHaveBeenCalledTimes(2);
    expect(cleanRoomMock.mock.calls.map((c) => c[0].room)).toEqual([201, 202]);
    expect(Object.keys(state.activeCleaningJobs)).toEqual(['201', '202']);

    // Calling again while 2 cleaners are busy should not start a 3rd job or duplicate
    await svc.scheduleCleaning(state, rooms, '10:05');
    expect(cleanRoomMock).toHaveBeenCalledTimes(2);

    // Finish room 201 -> slot opens for 102 (101 still occupied)
    svc.handleCleaningEvent(
      state,
      { eventId: 'e50', type: 'cleaning.finished', hotelTime: '10:30', payload: { room: 201 }, raw: {} },
      '10:30',
    );
    rooms[2] = makeRoom(201, { clean: true });
    await svc.scheduleCleaning(state, rooms, '10:30');
    expect(cleanRoomMock).toHaveBeenCalledTimes(3);
    expect(cleanRoomMock.mock.calls[2][0].room).toBe(102);
  });

  it('enforces max 1 concurrent repair job and prioritizes urgent/occupied issues', async () => {
    const rooms = [
      makeRoom(103, { broken: true, occupied: false }),
      makeRoom(304, { broken: true, occupied: true }),
    ];

    const repairRoomMock = vi.fn().mockResolvedValue({ ok: true, hotelTime: '11:00', data: {} });
    const api = {
      getRooms: vi.fn().mockResolvedValue({ hotelTime: '11:00', rooms }),
      repairRoom: repairRoomMock,
    } as unknown as HotelApiClient;

    const svc = new MaintenanceService(api, logger);
    const state = createEmptyState();
    state.brokenRoomsSince = {
      '103': { since: '10:00', urgent: false },
      '304': { since: '10:30', urgent: true },
    };

    await svc.scheduleRepairs(state, rooms, '11:00');
    expect(repairRoomMock).toHaveBeenCalledTimes(1);
    expect(repairRoomMock).toHaveBeenCalledWith({ room: 304 });

    // No duplicate while repair is active
    await svc.scheduleRepairs(state, rooms, '11:10');
    expect(repairRoomMock).toHaveBeenCalledTimes(1);

    // repair.finished clears job and allows next repair
    svc.handleMaintenanceEvent(
      state,
      { eventId: 'e60', type: 'repair.finished', hotelTime: '11:45', payload: { room: 304 }, raw: {} },
      '11:45',
    );
    rooms[1] = makeRoom(304, { broken: false });
    await svc.scheduleRepairs(state, rooms, '11:45');
    expect(repairRoomMock).toHaveBeenCalledTimes(2);
    expect(repairRoomMock).toHaveBeenLastCalledWith({ room: 103 });
  });
});
