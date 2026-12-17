import { NormalizedEvent, NormalizedRoom } from '../api/apiTypes.js';
import { HotelApiClient } from '../api/hotelApi.js';
import { Logger } from '../utils/logger.js';
import { HotelStateSnapshot } from '../utils/persistence.js';
import { diffHotelMinutes } from '../utils/timeUtils.js';
import { BookingService } from './bookingService.js';
import { GuestMessageService } from './guestMessageService.js';
import { HousekeepingService } from './housekeepingService.js';
import { MaintenanceService } from './maintenanceService.js';
import { NoticeService } from './noticeService.js';

export interface EventBatchSummary {
  eventsFetched: number;
  eventsProcessed: number;
  hotelTime: string;
  triggerAllocation: boolean;
  triggerHousekeeping: boolean;
  triggerMaintenance: boolean;
  triggerReplies: boolean;
  refreshRoomsNeeded: boolean;
  needsBookingsRefresh: boolean;
}

const MAX_PROCESSED_IDS_MEMORY = 5000;

export class EventService {
  private lastNewEventHotelTime: string | null = null;
  private lastStallProbeHotelTime: string | null = null;
  private maxSeenSeq = 0;

  constructor(
    private readonly api: HotelApiClient,
    private readonly bookingService: BookingService,
    private readonly housekeepingService: HousekeepingService,
    private readonly maintenanceService: MaintenanceService,
    private readonly guestMessageService: GuestMessageService,
    private readonly noticeService: NoticeService,
    private readonly logger: Logger,
  ) {}

  /**
   * Drains all available events from GET /events?after=<cursor> in pages of up to 50
   * and routes each unseen event in strict order to the responsible domain service.
   */
  async pollAndProcessEvents(
    state: HotelStateSnapshot,
    rooms: NormalizedRoom[],
  ): Promise<EventBatchSummary> {
    let hotelTime = state.lastHotelTime ?? '06:00';
    let eventsFetched = 0;
    let eventsProcessed = 0;
    let triggerAllocation = false;
    let triggerHousekeeping = false;
    let triggerMaintenance = false;
    let triggerReplies = false;
    let refreshRoomsNeeded = false;
    let needsBookingsRefresh = false;

    const processedSet = new Set(state.processedEventIds);

    const drainFromCursor = async (startCursor: string): Promise<void> => {
      let cursor = startCursor;
      for (let pageCount = 0; pageCount < 20; pageCount++) {
        const page = await this.api.getEvents(cursor);
        hotelTime = page.hotelTime;
        state.lastHotelTime = hotelTime;

        if (page.events.length === 0) {
          break;
        }

        eventsFetched += page.events.length;

        for (const event of page.events) {
          const eventSeq = typeof event.payload.seq === 'number' ? event.payload.seq : null;

          if (!processedSet.has(event.eventId)) {
            const outcome = this.dispatchEvent(state, event, rooms, hotelTime);
            triggerAllocation = triggerAllocation || outcome.triggerAllocation;
            triggerHousekeeping = triggerHousekeeping || outcome.triggerHousekeeping;
            triggerMaintenance = triggerMaintenance || outcome.triggerMaintenance;
            triggerReplies = triggerReplies || outcome.triggerReplies;
            refreshRoomsNeeded = refreshRoomsNeeded || outcome.refreshRoomsNeeded;
            needsBookingsRefresh = needsBookingsRefresh || outcome.needsBookingsRefresh;

            processedSet.add(event.eventId);
            state.processedEventIds.push(event.eventId);
            if (state.processedEventIds.length > MAX_PROCESSED_IDS_MEMORY) {
              state.processedEventIds.splice(0, state.processedEventIds.length - MAX_PROCESSED_IDS_MEMORY);
            }
            eventsProcessed++;
            this.lastNewEventHotelTime = hotelTime;
          }

          cursor = event.eventId;
          // Guard against out-of-order lower-seq events pulling lastEventCursor backwards
          if (eventSeq === null || eventSeq >= this.maxSeenSeq) {
            if (eventSeq !== null) this.maxSeenSeq = eventSeq;
            state.lastEventCursor = event.eventId;
          }
        }

        if (page.events.length < 50) {
          break;
        }
      }
    };

    await drainFromCursor(state.lastEventCursor);

    // Resilience guard: if 25+ hotel minutes pass with zero new events, probe an earlier cursor once
    // (or 0 if <45 events processed) in case an out-of-order event ID stalled `after=<cursor>`.
    if (eventsProcessed === 0 && this.lastNewEventHotelTime !== null) {
      const idleMinutes = diffHotelMinutes(this.lastNewEventHotelTime, hotelTime) ?? 0;
      const sinceLastProbe = this.lastStallProbeHotelTime
        ? (diffHotelMinutes(this.lastStallProbeHotelTime, hotelTime) ?? 999)
        : 999;

      if (idleMinutes >= 25 && sinceLastProbe >= 20) {
        this.lastStallProbeHotelTime = hotelTime;
        const fallbackIdx = Math.max(0, state.processedEventIds.length - 6);
        const probeCursor =
          state.processedEventIds.length < 45
            ? '0'
            : (state.processedEventIds[fallbackIdx] ?? '0');

        if (probeCursor !== state.lastEventCursor) {
          this.logger.warn({
            action: 'event_cursor_stall_probe',
            hotelTime,
            outcome: 'INFO',
            details: { currentCursor: state.lastEventCursor, probeCursor, idleMinutes },
          });
          await drainFromCursor(probeCursor);
        }
      }
    }

    return {
      eventsFetched,
      eventsProcessed,
      hotelTime,
      triggerAllocation,
      triggerHousekeeping,
      triggerMaintenance,
      triggerReplies,
      refreshRoomsNeeded,
      needsBookingsRefresh,
    };
  }

  private dispatchEvent(
    state: HotelStateSnapshot,
    event: NormalizedEvent,
    rooms: NormalizedRoom[],
    hotelTime: string,
  ): {
    triggerAllocation: boolean;
    triggerHousekeeping: boolean;
    triggerMaintenance: boolean;
    triggerReplies: boolean;
    refreshRoomsNeeded: boolean;
    needsBookingsRefresh: boolean;
  } {
    const t = event.type;

    if (
      t.startsWith('booking.') ||
      t.startsWith('booking_') ||
      t === 'new_booking' ||
      t.startsWith('guest.arrived') ||
      t.startsWith('guest_arrived') ||
      t === 'arrival' ||
      t.startsWith('guest.checked') ||
      t.startsWith('guest_checked') ||
      t === 'checkin' ||
      t === 'checkout' ||
      t === 'guest.left' ||
      t === 'guest_left' ||
      t === 'no_show' ||
      t === 'room.assigned'
    ) {
      const res = this.bookingService.handleBookingEvent(state, event, hotelTime);
      return {
        triggerAllocation: res.triggerAllocation,
        triggerHousekeeping: res.dirtyRoomDetected !== null,
        triggerMaintenance: false,
        triggerReplies: false,
        refreshRoomsNeeded: res.dirtyRoomDetected !== null || t.includes('checked_out') || t === 'checkout',
        needsBookingsRefresh: res.needsBookingsRefresh,
      };
    }

    if (t.startsWith('cleaning.') || t.startsWith('cleaning_') || t === 'room.cleaned' || t === 'room.dirty') {
      const res = this.housekeepingService.handleCleaningEvent(state, event, hotelTime);
      const finished = res.roomCleaned !== null;
      return {
        triggerAllocation: finished,
        triggerHousekeeping: true,
        triggerMaintenance: false,
        triggerReplies: false,
        refreshRoomsNeeded: finished,
        needsBookingsRefresh: false,
      };
    }

    if (
      t.startsWith('repair.') ||
      t.startsWith('repair_') ||
      t === 'room.repaired' ||
      t === 'room.broken' ||
      t === 'maintenance.required' ||
      t === 'room.issue' ||
      t === 'issue.reported'
    ) {
      const res = this.maintenanceService.handleMaintenanceEvent(state, event, hotelTime);
      const finished = res.roomRepaired !== null;
      return {
        triggerAllocation: finished,
        triggerHousekeeping: finished,
        triggerMaintenance: true,
        triggerReplies: false,
        refreshRoomsNeeded: finished || res.roomBroken !== null,
        needsBookingsRefresh: false,
      };
    }

    if (t.includes('message')) {
      const record = this.guestMessageService.handleMessageEvent(state, event, hotelTime);
      return {
        triggerAllocation: false,
        triggerHousekeeping: false,
        triggerMaintenance: Boolean(record?.room && (record.topics.includes('room_problem') || record.topics.includes('safety'))),
        triggerReplies: record !== null,
        refreshRoomsNeeded: false,
        needsBookingsRefresh: false,
      };
    }

    if (t.includes('notice') || t === 'management.alert' || t === 'directive') {
      const res = this.noticeService.handleNoticeEvent(state, event, rooms, hotelTime);
      return {
        ...res,
        triggerReplies: false,
        refreshRoomsNeeded: res.triggerAllocation || res.triggerHousekeeping || res.triggerMaintenance,
        needsBookingsRefresh: false,
      };
    }

    this.logger.warn({
      eventId: event.eventId,
      action: 'unrecognized_event_type',
      hotelTime: event.hotelTime ?? hotelTime,
      outcome: 'INFO',
      details: { type: event.type, raw: event.raw },
    });

    return {
      triggerAllocation: false,
      triggerHousekeeping: false,
      triggerMaintenance: false,
      triggerReplies: false,
      refreshRoomsNeeded: false,
      needsBookingsRefresh: false,
    };
  }
}
