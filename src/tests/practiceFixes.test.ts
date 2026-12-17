import { describe, expect, it, vi } from 'vitest';
import { NormalizedRoom, deriveRoomMetadata } from '../api/apiTypes.js';
import { HotelApiClient } from '../api/hotelApi.js';
import { BookingService } from '../services/bookingService.js';
import { GuestMessageService, analyzeGuestMessage } from '../services/guestMessageService.js';
import { MaintenanceService } from '../services/maintenanceService.js';
import { NoticeService, parseManagementNotice } from '../services/noticeService.js';
import { RoomAllocationService } from '../services/roomAllocationService.js';
import { Logger } from '../utils/logger.js';
import { createEmptyState } from '../utils/persistence.js';

function makeAllRooms(): NormalizedRoom[] {
  const rooms: NormalizedRoom[] = [];
  for (const f of [1, 2, 3, 4]) {
    for (const u of [1, 2, 3, 4, 5]) {
      const num = f * 100 + u;
      const meta = deriveRoomMetadata(num);
      rooms.push({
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
  return rooms;
}

describe('Practice Run Regression Tests', () => {
  const logger = new Logger();

  it('preserves family room_type when guest.arrived event has type="guest.arrived" and no room_type', () => {
    const api = {} as HotelApiClient;
    const alloc = new RoomAllocationService();
    const bookingSvc = new BookingService(api, alloc, logger);
    const state = createEmptyState();

    bookingSvc.handleBookingEvent(
      state,
      {
        eventId: 'E18',
        type: 'booking.created',
        hotelTime: '09:40',
        payload: {
          type: 'booking.created',
          booking_id: 'B6604',
          guest: 'Sam Zhang',
          room_type: 'family',
          children: 3,
          comment: 'We are coming by train.',
        },
        raw: {},
      },
      '09:40',
    );

    expect(state.bookings['B6604'].roomType).toBe('family');

    bookingSvc.handleBookingEvent(
      state,
      {
        eventId: 'E44',
        type: 'guest.arrived',
        hotelTime: '17:04',
        payload: {
          type: 'guest.arrived',
          booking_id: 'B6604',
        },
        raw: {},
      },
      '17:04',
    );

    expect(state.bookings['B6604'].roomType).toBe('family');
  });

  it('handles floor X or higher and comment-implied larger bed requirements', () => {
    const alloc = new RoomAllocationService();
    const rooms = makeAllRooms();

    const liamSelection = alloc.selectBestRoom({
      booking: {
        bookingId: 'B6564',
        roomType: 'single',
        comments: 'Street noise keeps me awake, so please put us on floor 3 or higher.',
        status: 'arrived',
        assignedRoom: null,
      },
      rooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(liamSelection.selectedRoom?.floor).toBeGreaterThanOrEqual(3);

    const quentinSelection = alloc.selectBestRoom({
      booking: {
        bookingId: 'B6622',
        roomType: 'single',
        comments: 'My sister is joining me now, so we need a bigger bed than I booked.',
        status: 'arrived',
        assignedRoom: null,
      },
      rooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(['double', 'family']).toContain(quentinSelection.selectedRoom?.type);
  });

  it('detects Spanish room problem message and triggers room repair', () => {
    const analysis = analyzeGuestMessage(
      'La ducha no funciona, sale muy poca agua. ¿Pueden venir a arreglarla?',
    );
    expect(analysis.topics).toEqual(expect.arrayContaining(['room_problem', 'question']));
    expect(analysis.escalate).toBe(false);

    const maintenance = new MaintenanceService({} as HotelApiClient, logger);
    const msgSvc = new GuestMessageService({} as HotelApiClient, maintenance, logger);
    const state = createEmptyState();
    msgSvc.handleMessageEvent(
      state,
      {
        eventId: 'E27',
        type: 'guest.message',
        hotelTime: '12:36',
        payload: {
          message_id: 'M104',
          booking_id: 'B6503',
          room: 301,
          text: 'La ducha no funciona, sale muy poca agua. ¿Pueden venir a arreglarla?',
        },
        raw: {},
      },
      '12:36',
    );
    expect(state.brokenRoomsSince['301']).toBeDefined();
  });

  it('handles safety inspector notice: blocks rooms for 1 hour, relocates occupied guests, and marks old rooms dirty', async () => {
    const parsed = parseManagementNotice(
      'A safety inspector is coming. Rooms 102 and 401 must be empty and clean at 17:10 and stay that way for one hour. Guests in those rooms need to be moved.',
      '14:10',
    );
    expect(parsed.confidence).toBe('high');
    expect(parsed.actionType).toBe('block_room');
    expect(parsed.rooms).toEqual([102, 401]);
    expect(parsed.deadlineHotelTime).toBe('17:10');
    expect(parsed.blockUntilHotelTime).toBe('18:10');
    expect(parsed.relocateOccupied).toBe(true);
    expect(parsed.alsoClean).toBe(true);

    const rooms = makeAllRooms();
    rooms.find((r) => r.room === 102)!.occupied = true;
    rooms.find((r) => r.room === 401)!.occupied = true;

    const assignMock = vi.fn().mockResolvedValue({ ok: true, hotelTime: '14:10', data: {} });
    const api = { assignRoom: assignMock } as unknown as HotelApiClient;
    const alloc = new RoomAllocationService();
    const bookingSvc = new BookingService(api, alloc, logger);
    const noticeSvc = new NoticeService(new MaintenanceService(api, logger), logger);

    const state = createEmptyState();
    state.bookings['B6495'] = {
      bookingId: 'B6495',
      roomType: 'single',
      comments: '',
      status: 'in_house',
      assignedRoom: 102,
      checkedIn: true,
    };
    state.bookings['B6496'] = {
      bookingId: 'B6496',
      roomType: 'single',
      comments: '',
      status: 'in_house',
      assignedRoom: 401,
      checkedIn: true,
    };

    const noticeOutcome = noticeSvc.handleNoticeEvent(
      state,
      {
        eventId: 'E32',
        type: 'management.notice',
        hotelTime: '14:10',
        payload: {
          notice_id: 'E32',
          text: 'A safety inspector is coming. Rooms 102 and 401 must be empty and clean at 17:10 and stay that way for one hour. Guests in those rooms need to be moved.',
        },
        raw: {},
      },
      rooms,
      '14:10',
    );
    expect(noticeOutcome.triggerAllocation).toBe(true);
    expect(state.blockedRooms['102'].untilHotelTime).toBe('18:10');
    expect(state.blockedRooms['401'].untilHotelTime).toBe('18:10');

    await bookingSvc.allocateWaitingGuests(state, rooms, '14:10');
    expect(assignMock).toHaveBeenCalledTimes(2);
    expect(state.bookings['B6495'].assignedRoom).not.toBe(102);
    expect(state.bookings['B6496'].assignedRoom).not.toBe(401);
    expect(state.dirtyRoomsSince['102']).toBe('14:10');
    expect(state.dirtyRoomsSince['401']).toBe('14:10');
  });

  it('preserves cancellation when booking.cancelled arrives before booking.created', () => {
    const bookingSvc = new BookingService({} as HotelApiClient, new RoomAllocationService(), logger);
    const state = createEmptyState();

    bookingSvc.handleBookingEvent(
      state,
      {
        eventId: 'E33',
        type: 'booking.cancelled',
        hotelTime: '14:15',
        payload: { booking_id: 'B6614' },
        raw: {},
      },
      '14:15',
    );
    bookingSvc.handleBookingEvent(
      state,
      {
        eventId: 'E31',
        type: 'booking.created',
        hotelTime: '14:34',
        payload: { booking_id: 'B6614', room_type: 'family', comment: '' },
        raw: {},
      },
      '14:34',
    );
    expect(state.bookings['B6614'].cancelled).toBe(true);
  });

  it('prefers double over single when roomTypeKnown is false and falls back to overdue expected bookings', async () => {
    const rooms = makeAllRooms();
    const alloc = new RoomAllocationService();
    const unknownSelection = alloc.selectBestRoom({
      booking: {
        bookingId: 'B7207',
        roomType: 'single',
        roomTypeKnown: false,
        comments: '',
        status: 'arrived',
        assignedRoom: null,
      },
      rooms,
      activeBookings: [],
      blockedRooms: {},
    });
    expect(unknownSelection.selectedRoom?.type).toBe('double');

    const assignMock = vi.fn().mockResolvedValue({ ok: true, hotelTime: '17:30', data: {} });
    const bookingSvc = new BookingService(
      { assignRoom: assignMock } as unknown as HotelApiClient,
      alloc,
      logger,
    );
    const state = createEmptyState();
    state.bookings['B7248'] = {
      bookingId: 'B7248',
      guestName: 'Dev Zhang',
      roomType: 'double',
      roomTypeKnown: true,
      comments: 'Looking forward to it!',
      status: 'expected',
      assignedRoom: null,
      arrivalTime: '5:25pm',
      stepFreeRequired: true,
    };

    await bookingSvc.allocateWaitingGuests(state, rooms, '17:30');
    expect(assignMock).toHaveBeenCalledTimes(1);
    expect([103, 104, 105]).toContain(assignMock.mock.calls[0][0].room);
  });

  it('normalizes live GET /rooms (occupied_by, cleaner_inside) and GET /bookings pagination metadata', async () => {
    const { normalizeBookingsResponse, normalizeRoomsResponse } = await import('../api/apiTypes.js');
    const roomsParsed = normalizeRoomsResponse({
      hotel_time: '07:00',
      rooms: [
        { room: 101, floor: 1, type: 'single', occupied_by: 'B6019', clean: true, cleaner_inside: false },
        { room: 203, floor: 2, type: 'double', occupied_by: null, clean: false, cleaner_inside: true },
      ],
    });
    expect(roomsParsed.rooms[0].occupied).toBe(true);
    expect(roomsParsed.rooms[0].assignedBookingId).toBe('B6019');
    expect(roomsParsed.rooms[1].occupied).toBe(false);
    expect(roomsParsed.rooms[1].cleaningInProgress).toBe(true);

    const bookingsParsed = normalizeBookingsResponse({
      hotel_time: '07:01',
      page: 1,
      pages: 3,
      bookings: [{ booking_id: 'B6001', guest: 'Will Costa', room_type: 'double', status: 'in_house', room: 303 }],
    });
    expect(bookingsParsed.page).toBe(1);
    expect(bookingsParsed.pages).toBe(3);
    expect(bookingsParsed.bookings).toHaveLength(1);
  });
});
