import { describe, expect, it } from 'vitest';
import { NormalizedRoom, deriveRoomMetadata } from '../api/apiTypes.js';
import { RoomAllocationService, parseGuestPreferences } from '../services/roomAllocationService.js';
import { PersistedBookingRecord } from '../utils/persistence.js';

function makeRoom(
  room: number,
  overrides: Partial<NormalizedRoom> = {},
): NormalizedRoom {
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

function makeAll20Rooms(): NormalizedRoom[] {
  const rooms: NormalizedRoom[] = [];
  for (const floor of [1, 2, 3, 4]) {
    for (const unit of [1, 2, 3, 4, 5]) {
      rooms.push(makeRoom(floor * 100 + unit));
    }
  }
  return rooms;
}

function makeBooking(overrides: Partial<PersistedBookingRecord> = {}): PersistedBookingRecord {
  return {
    bookingId: 'B1',
    roomType: 'single',
    comments: '',
    status: 'arrived',
    assignedRoom: null,
    ...overrides,
  };
}

describe('RoomLayout & RoomAllocationService', () => {
  const service = new RoomAllocationService();

  it('derives floor and room category from room number rules', () => {
    expect(deriveRoomMetadata(101)).toEqual({ floor: 1, type: 'single' });
    expect(deriveRoomMetadata(202)).toEqual({ floor: 2, type: 'single' });
    expect(deriveRoomMetadata(304)).toEqual({ floor: 3, type: 'double' });
    expect(deriveRoomMetadata(405)).toEqual({ floor: 4, type: 'family' });
  });

  it('preserves larger rooms when an exact-size room is available', () => {
    const rooms = [makeRoom(205), makeRoom(203), makeRoom(201)];
    const result = service.selectBestRoom({
      booking: makeBooking({ roomType: 'single' }),
      rooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(result.selectedRoom?.room).toBe(201);
  });

  it('never assigns a smaller room than booked, but upgrades when needed', () => {
    const rooms = [makeRoom(201), makeRoom(202), makeRoom(205)];
    const resultDouble = service.selectBestRoom({
      booking: makeBooking({ roomType: 'double' }),
      rooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(resultDouble.selectedRoom?.room).toBe(205);

    const noFamilyRooms = [makeRoom(201), makeRoom(203)];
    const resultFamily = service.selectBestRoom({
      booking: makeBooking({ roomType: 'family' }),
      rooms: noFamilyRooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(resultFamily.selectedRoom).toBeNull();
  });

  it('enforces floor 1 for step-free guests and preserves floor 1 for others', () => {
    const rooms = makeAll20Rooms();

    // Non-step-free single guest should get floor 2+ (201) rather than consuming 101
    const regularResult = service.selectBestRoom({
      booking: makeBooking({ bookingId: 'REG', roomType: 'single', comments: '' }),
      rooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(regularResult.selectedRoom?.floor).toBeGreaterThan(1);

    // Step-free guest must receive floor 1
    const stepFreeResult = service.selectBestRoom({
      booking: makeBooking({
        bookingId: 'SF',
        roomType: 'double',
        comments: 'Guest uses a wheelchair and needs step-free access.',
      }),
      rooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(stepFreeResult.selectedRoom?.floor).toBe(1);
    expect(['double', 'family']).toContain(stepFreeResult.selectedRoom?.type);

    // If all floor 1 rooms are occupied/dirty, step-free guest gets NO room (never floor 2+)
    const noFloor1 = rooms.map((r) => (r.floor === 1 ? { ...r, occupied: true } : r));
    const blockedStepFree = service.selectBestRoom({
      booking: makeBooking({
        bookingId: 'SF2',
        roomType: 'single',
        comments: 'Mobility impairment, no stairs please.',
      }),
      rooms: noFloor1,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(blockedStepFree.selectedRoom).toBeNull();
  });

  it('reads guest comments for room number, floor, quietness, and attributes', () => {
    const prefs = parseGuestPreferences('Light sleeper, quiet high floor preferred, balcony if possible.');
    expect(prefs.quietPreferred).toBe(true);
    expect(prefs.preferredFloors).toEqual([4, 3]);
    expect(prefs.requestedTags).toContain('balcony');

    const rooms = [
      makeRoom(203, { attributesText: 'street' }),
      makeRoom(303, { attributesText: 'courtyard' }),
      makeRoom(403, { attributesText: 'quiet balcony' }),
    ];
    const result = service.selectBestRoom({
      booking: makeBooking({
        roomType: 'double',
        comments: 'Light sleeper, quiet high floor preferred, balcony if possible.',
      }),
      rooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(result.selectedRoom?.room).toBe(403);
  });

  it('honors explicit room requests when clean, free, and suitable', () => {
    const rooms = makeAll20Rooms();
    const result = service.selectBestRoom({
      booking: makeBooking({
        roomType: 'double',
        comments: 'We stayed in room 304 last time and would love it again.',
      }),
      rooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(result.selectedRoom?.room).toBe(304);
  });

  it('never selects dirty, broken, occupied, cleaning, or blocked rooms', () => {
    const rooms = [
      makeRoom(201, { clean: false }),
      makeRoom(202, { broken: true }),
      makeRoom(101, { occupied: true }),
      makeRoom(102, { cleaningInProgress: true }),
      makeRoom(301),
      makeRoom(302),
    ];
    const result = service.selectBestRoom({
      booking: makeBooking({ roomType: 'single' }),
      rooms,
      activeBookings: [],
      blockedRooms: { '301': { reason: 'VIP hold' } },
    });
    expect(result.selectedRoom?.room).toBe(302);
  });

  it('does not move assigned guests unless their room is broken, blocked, or invalid', () => {
    const rooms = makeAll20Rooms();
    const ok = service.shouldReassignExistingBooking({
      booking: makeBooking({ assignedRoom: 203, roomType: 'double', checkedIn: true }),
      rooms,
      blockedRooms: {},
    });
    expect(ok.shouldMove).toBe(false);

    const brokenRooms = rooms.map((r) => (r.room === 203 ? { ...r, broken: true } : r));
    const brokenCheck = service.shouldReassignExistingBooking({
      booking: makeBooking({ assignedRoom: 203, roomType: 'double', checkedIn: true }),
      rooms: brokenRooms,
      blockedRooms: {},
    });
    expect(brokenCheck.shouldMove).toBe(true);
  });
});
