import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  normalizeBookingsResponse,
  normalizeEventsResponse,
  normalizeRoomsResponse,
  normalizeStatusResponse,
} from '../api/apiTypes.js';
import { HotelApiClient } from '../api/hotelApi.js';
import { DeadlineMonitor } from '../engine/deadlineMonitor.js';
import { HotelEngine } from '../engine/hotelEngine.js';
import { Logger } from '../utils/logger.js';
import { StatePersistence, createEmptyState } from '../utils/persistence.js';

describe('API normalizers, DeadlineMonitor, and Operator Controls', () => {
  it('validates and normalizes GET payloads and reports schema warnings when fields are missing', () => {
    const statusOk = normalizeStatusResponse({ hotel_time: '09:15', status: 'running' });
    expect(statusOk.warnings).toHaveLength(0);
    expect(statusOk.data.dayFinished).toBe(false);

    const statusDone = normalizeStatusResponse({ hotel_time: '22:00', status: 'finished' });
    expect(statusDone.data.dayFinished).toBe(true);

    const roomsBad = normalizeRoomsResponse({ unexpected: true });
    expect(roomsBad.warnings.length).toBeGreaterThan(0);

    const bookingsOk = normalizeBookingsResponse({
      hotel_time: '09:15',
      bookings: [{ booking_id: 'B1', room_type: 'double', comments: 'Quiet please' }],
    });
    expect(bookingsOk.warnings).toHaveLength(0);
    expect(bookingsOk.bookings[0].roomType).toBe('double');

    const eventsOk = normalizeEventsResponse({
      hotel_time: '09:15',
      events: [{ event_id: '10', type: 'guest.arrived', payload: { booking_id: 'B1' } }],
    });
    expect(eventsOk.warnings).toHaveLength(0);
    expect(eventsOk.data.nextCursor).toBe('10');
  });

  it('expires timed room blocks and emits deduplicated deadline alerts', () => {
    const logger = new Logger();
    const alertSpy = vi.spyOn(logger, 'log');
    const monitor = new DeadlineMonitor(logger);
    const state = createEmptyState();

    state.blockedRooms['205'] = { reason: 'VIP hold', untilHotelTime: '12:00' };
    state.dirtyRoomsSince['102'] = '08:00'; // 4h deadline = 12:00
    state.brokenRoomsSince['301'] = { since: '10:00', urgent: false }; // 2h deadline = 12:00

    const res = monitor.evaluate(state, '12:00');
    expect(res.expiredBlocksCount).toBe(1);
    expect(state.blockedRooms['205']).toBeUndefined();
    expect(alertSpy).toHaveBeenCalled();

    const callsAfterFirst = alertSpy.mock.calls.length;
    monitor.evaluate(state, '12:01');
    // Alerts are deduplicated per SLA stage so logs are not flooded
    expect(alertSpy.mock.calls.length).toBe(callsAfterFirst);
  });

  it('executes manual operator file commands cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hotel-op-'));
    const stateFile = path.join(tmpDir, 'state.json');
    const opFile = path.join(tmpDir, 'operator.json');

    const assignMock = vi.fn().mockResolvedValue({ ok: true, hotelTime: '11:00', data: {} });
    const mockApi = {
      getStatus: vi.fn().mockResolvedValue({ hotelTime: '11:00', dayFinished: true, statusText: 'finished', raw: {} }),
      getRooms: vi.fn().mockResolvedValue({ hotelTime: '11:00', rooms: [] }),
      getBookings: vi.fn().mockResolvedValue({ hotelTime: '11:00', bookings: [] }),
      getEvents: vi.fn().mockResolvedValue({ hotelTime: '11:00', events: [], nextCursor: null, raw: {} }),
      assignRoom: assignMock,
    } as unknown as HotelApiClient;

    const engine = new HotelEngine(mockApi, new StatePersistence(stateFile), new Logger(), {
      pollIntervalMs: 500,
      operatorActionFile: opFile,
      enableInteractiveCli: false,
    });

    await engine.executeOperatorCommand({ action: 'block', room: 404, reason: 'Owner stay' });
    expect(engine.getState().blockedRooms['404']).toBeDefined();

    await engine.executeOperatorCommand({ action: 'unblock', room: 404 });
    expect(engine.getState().blockedRooms['404']).toBeUndefined();

    await engine.executeOperatorCommand({ action: 'assign', booking_id: 'B77', room: 202 });
    expect(assignMock).toHaveBeenCalledWith({ booking_id: 'B77', room: 202 });

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
