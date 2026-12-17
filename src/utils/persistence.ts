import fs from 'node:fs';
import path from 'node:path';

export interface ActiveJobRecord {
  room: number;
  startedAtHotelTime: string;
  expectedFinishHotelTime: string | null;
  startedEventId?: string | null;
}

export interface PersistedBookingRecord {
  bookingId: string;
  guestName?: string;
  roomType: 'single' | 'double' | 'family';
  roomTypeKnown?: boolean;
  comments: string;
  status: string;
  assignedRoom: number | null;
  arrivalTime?: string | null;
  waitDeadlineHotelTime?: string | null;
  checkedIn?: boolean;
  checkedOut?: boolean;
  cancelled?: boolean;
  stepFreeRequired?: boolean;
  raw?: Record<string, unknown>;
}

export interface PersistedMessageRecord {
  messageId: string;
  bookingId?: string | null;
  room?: number | null;
  text: string;
  receivedAtHotelTime: string;
  deadlineHotelTime: string | null;
  topics: string[];
  escalate: boolean;
  status: 'pending' | 'replied' | 'uncertain_sent' | 'failed';
  replyText?: string;
  error?: string;
}

export interface PersistedNoticeRecord {
  noticeId: string;
  eventId: string;
  text: string;
  receivedAtHotelTime: string;
  deadlineHotelTime: string | null;
  status: 'pending' | 'executed' | 'needs_human' | 'acknowledged' | 'failed';
  interpretation?: string;
  actionsTaken?: string[];
  error?: string;
}

export interface HotelStateSnapshot {
  version: number;
  lastEventCursor: string;
  processedEventIds: string[];
  lastHotelTime: string | null;
  dayStatus: string | null;
  bookings: Record<string, PersistedBookingRecord>;
  dirtyRoomsSince: Record<string, string>; // roomNumber -> hotelTime became dirty
  brokenRoomsSince: Record<
    string,
    { since: string; urgent: boolean; reason?: string; source?: 'rooms' | 'event' | 'message' | 'notice' }
  >;
  activeCleaningJobs: Record<string, ActiveJobRecord>; // roomNumber -> job
  activeRepairJobs: Record<string, ActiveJobRecord>; // roomNumber -> job
  blockedRooms: Record<string, { reason: string; untilHotelTime?: string | null }>;
  repliedMessageIds: string[];
  uncertainPostActions: Array<{
    key: string;
    endpoint: string;
    payload: Record<string, unknown>;
    hotelTime: string | null;
    error: string;
  }>;
  messages: Record<string, PersistedMessageRecord>;
  notices: Record<string, PersistedNoticeRecord>;
}

export function createEmptyState(): HotelStateSnapshot {
  return {
    version: 1,
    lastEventCursor: '0',
    processedEventIds: [],
    lastHotelTime: null,
    dayStatus: null,
    bookings: {},
    dirtyRoomsSince: {},
    brokenRoomsSince: {},
    activeCleaningJobs: {},
    activeRepairJobs: {},
    blockedRooms: {},
    repliedMessageIds: [],
    uncertainPostActions: [],
    messages: {},
    notices: {},
  };
}

export class StatePersistence {
  constructor(private readonly filePath: string) {}

  load(): HotelStateSnapshot {
    if (!fs.existsSync(this.filePath)) {
      return createEmptyState();
    }

    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<HotelStateSnapshot>;
      return {
        ...createEmptyState(),
        ...parsed,
        processedEventIds: Array.isArray(parsed.processedEventIds) ? parsed.processedEventIds : [],
        repliedMessageIds: Array.isArray(parsed.repliedMessageIds) ? parsed.repliedMessageIds : [],
        uncertainPostActions: Array.isArray(parsed.uncertainPostActions) ? parsed.uncertainPostActions : [],
        bookings: parsed.bookings ?? {},
        dirtyRoomsSince: parsed.dirtyRoomsSince ?? {},
        brokenRoomsSince: parsed.brokenRoomsSince ?? {},
        activeCleaningJobs: parsed.activeCleaningJobs ?? {},
        activeRepairJobs: parsed.activeRepairJobs ?? {},
        blockedRooms: parsed.blockedRooms ?? {},
        messages: parsed.messages ?? {},
        notices: parsed.notices ?? {},
      };
    } catch (err) {
      throw new Error(`Failed to parse state file at ${this.filePath}: ${(err as Error).message}`);
    }
  }

  save(state: HotelStateSnapshot): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tempPath, this.filePath);
  }
}
