import { describe, expect, it, vi } from 'vitest';
import { ApiCallError, HotelApiClient } from '../api/hotelApi.js';
import { GuestMessageService, analyzeGuestMessage } from '../services/guestMessageService.js';
import { MaintenanceService } from '../services/maintenanceService.js';
import { NoticeService, parseManagementNotice } from '../services/noticeService.js';
import { Logger } from '../utils/logger.js';
import { createEmptyState } from '../utils/persistence.js';

describe('GuestMessageService & NoticeService', () => {
  const logger = new Logger();

  it('classifies all applicable topics and sets escalation rules accurately', () => {
    const safetyAndRoom = analyzeGuestMessage(
      'There are sparks coming out of the electrical outlet and the bathroom is leaking! Can someone fix this immediately?',
    );
    expect(safetyAndRoom.topics).toEqual(expect.arrayContaining(['safety', 'room_problem', 'question']));
    expect(safetyAndRoom.escalate).toBe(true);

    const refundAndNoise = analyzeGuestMessage(
      'The street construction noise kept us awake all night, we want a full refund!',
    );
    expect(refundAndNoise.topics).toEqual(expect.arrayContaining(['noise', 'refund']));
    expect(refundAndNoise.escalate).toBe(true);
    // Must NEVER promise a refund
    expect(refundAndNoise.replyText.toLowerCase()).toContain('only a hotel manager');
    expect(refundAndNoise.replyText.toLowerCase()).not.toContain('approved your refund');
    expect(refundAndNoise.replyText.toLowerCase()).not.toContain('will refund you');

    const standardQuery = analyzeGuestMessage(
      'Our flight is delayed so we will have a late arrival around 21:00. Also, I lost my charger last stay — is breakfast included?',
    );
    expect(standardQuery.topics).toEqual(
      expect.arrayContaining(['late_arrival', 'lost_property', 'question']),
    );
    expect(standardQuery.escalate).toBe(false);
  });

  it('never retries a reply when POST outcome is uncertain and never replies twice', async () => {
    const replyMock = vi.fn().mockRejectedValue(
      new ApiCallError('Request timeout', { outcomeKind: 'uncertain' }),
    );
    const api = { replyMessage: replyMock } as unknown as HotelApiClient;
    const maintenance = new MaintenanceService(api, logger);
    const svc = new GuestMessageService(api, maintenance, logger);

    const state = createEmptyState();
    svc.handleMessageEvent(
      state,
      {
        eventId: 'e1',
        type: 'guest.message',
        hotelTime: '09:00',
        payload: { message_id: 'msg-1', text: 'AC is broken in room 204', room: 204 },
        raw: {},
      },
      '09:00',
    );

    // Room problem with room number should also register broken room
    expect(state.brokenRoomsSince['204']).toBeDefined();

    await svc.processPendingReplies(state, '09:01');
    expect(replyMock).toHaveBeenCalledTimes(1);
    expect(state.messages['msg-1'].status).toBe('uncertain_sent');
    expect(state.uncertainPostActions).toHaveLength(1);

    // Subsequent tick must NOT retry uncertain reply
    await svc.processPendingReplies(state, '09:05');
    expect(replyMock).toHaveBeenCalledTimes(1);
  });

  it('parses clear management notices with deadlines and flags ambiguous ones for operator', () => {
    const cleanNotice = parseManagementNotice('Please clean room 305 before 14:30 for VIP arrival.', '12:00');
    expect(cleanNotice.confidence).toBe('high');
    expect(cleanNotice.actionType).toBe('clean_room');
    expect(cleanNotice.rooms).toEqual([305]);
    expect(cleanNotice.deadlineHotelTime).toBe('14:30');

    const blockNotice = parseManagementNotice(
      'Close room 201 within 30 minutes and move any guest out immediately due to plumbing work.',
      '10:15',
    );
    expect(blockNotice.confidence).toBe('high');
    expect(blockNotice.actionType).toBe('block_room');
    expect(blockNotice.relocateOccupied).toBe(true);
    expect(blockNotice.deadlineHotelTime).toBe('10:45');

    const ambiguousNotice = parseManagementNotice(
      'Call the external plumber and send champagne to VIP guests on floor 4 by 16:00.',
      '11:00',
    );
    expect(ambiguousNotice.confidence).toBe('uncertain');
    expect(ambiguousNotice.actionType).toBe('unknown');

    const noticeService = new NoticeService(new MaintenanceService({} as HotelApiClient, logger), logger);
    const state = createEmptyState();
    noticeService.handleNoticeEvent(
      state,
      {
        eventId: 'e99',
        type: 'management.notice',
        hotelTime: '11:00',
        payload: { notice_id: 'N1', text: 'Call the external plumber and approve refund for guest.' },
        raw: {},
      },
      [],
      '11:00',
    );
    expect(state.notices['N1'].status).toBe('needs_human');
  });
});
