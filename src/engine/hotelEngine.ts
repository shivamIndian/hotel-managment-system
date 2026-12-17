import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { ALLOWED_TOPICS, AllowedTopic, NormalizedRoom } from '../api/apiTypes.js';
import { HotelApiClient } from '../api/hotelApi.js';
import { BookingService } from '../services/bookingService.js';
import { EventService } from '../services/eventService.js';
import { GuestMessageService } from '../services/guestMessageService.js';
import { HousekeepingService } from '../services/housekeepingService.js';
import { MaintenanceService } from '../services/maintenanceService.js';
import { NoticeService } from '../services/noticeService.js';
import { RoomAllocationService } from '../services/roomAllocationService.js';
import { Logger } from '../utils/logger.js';
import { HotelStateSnapshot, StatePersistence } from '../utils/persistence.js';
import { diffHotelMinutes } from '../utils/timeUtils.js';
import { DeadlineMonitor } from './deadlineMonitor.js';
import { SequentialScheduler } from './scheduler.js';

export interface EngineOptions {
  pollIntervalMs: number;
  operatorActionFile: string;
  enableInteractiveCli?: boolean;
}

export interface OperatorFileCommand {
  id?: string;
  action: 'assign' | 'clean' | 'repair' | 'reply' | 'block' | 'unblock' | 'ack_notice';
  booking_id?: string;
  room?: number;
  message_id?: string;
  text?: string;
  topics?: AllowedTopic[];
  escalate?: boolean;
  reason?: string;
  notice_id?: string;
}

export class HotelEngine {
  readonly allocationService: RoomAllocationService;
  readonly bookingService: BookingService;
  readonly housekeepingService: HousekeepingService;
  readonly maintenanceService: MaintenanceService;
  readonly guestMessageService: GuestMessageService;
  readonly noticeService: NoticeService;
  readonly eventService: EventService;
  readonly deadlineMonitor: DeadlineMonitor;
  private readonly scheduler: SequentialScheduler;

  private state: HotelStateSnapshot;
  private cachedRooms: NormalizedRoom[] = [];
  private lastRoomsRefreshAt = 0;
  private lastBookingsRefreshAt = 0;
  private lastSummaryPrintedAt = 0;
  private lastSeenHotelHour: string | null = null;
  private sawRunningDay = false;
  private rl: readline.Interface | null = null;
  private readonly processedOperatorCmdIds = new Set<string>();

  constructor(
    private readonly api: HotelApiClient,
    private readonly persistence: StatePersistence,
    private readonly logger: Logger,
    private readonly options: EngineOptions,
  ) {
    this.state = this.persistence.load();
    this.allocationService = new RoomAllocationService();
    this.maintenanceService = new MaintenanceService(this.api, this.logger);
    this.housekeepingService = new HousekeepingService(this.api, this.logger);
    this.bookingService = new BookingService(this.api, this.allocationService, this.logger);
    this.guestMessageService = new GuestMessageService(
      this.api,
      this.maintenanceService,
      this.logger,
    );
    this.noticeService = new NoticeService(this.maintenanceService, this.logger);
    this.eventService = new EventService(
      this.api,
      this.bookingService,
      this.housekeepingService,
      this.maintenanceService,
      this.guestMessageService,
      this.noticeService,
      this.logger,
    );
    this.deadlineMonitor = new DeadlineMonitor(this.logger);
    this.scheduler = new SequentialScheduler({
      intervalMs: this.options.pollIntervalMs,
      onError: (err, consecutive) => {
        this.logger.error({
          action: 'engine_tick_error',
          hotelTime: this.state.lastHotelTime,
          outcome: 'FAILED',
          error: `${err.message} (consecutive=${consecutive})`,
        });
      },
    });
  }

  getState(): HotelStateSnapshot {
    return this.state;
  }

  async runUntilDayFinished(): Promise<void> {
    this.logger.info({
      action: 'engine_startup',
      hotelTime: this.state.lastHotelTime,
      outcome: 'SUCCESS',
      details: {
        cursor: this.state.lastEventCursor,
        operatorActionFile: this.options.operatorActionFile,
      },
    });

    if (this.options.enableInteractiveCli && process.stdin.isTTY) {
      this.setupInteractiveCli();
    }

    try {
      await this.scheduler.start(() => this.runSingleTick());
    } finally {
      this.closeCli();
      this.persistence.save(this.state);
    }

    this.printStatusSummary('FINAL');
    this.logger.info({
      action: 'engine_shutdown',
      hotelTime: this.state.lastHotelTime,
      outcome: 'SUCCESS',
      details: { dayStatus: this.state.dayStatus },
    });
  }

  stop(): void {
    this.scheduler.stop();
    this.closeCli();
    this.persistence.save(this.state);
  }

  /**
   * Executes one deterministic orchestration cycle. Public for unit/integration testing.
   */
  async runSingleTick(): Promise<{ stop: boolean }> {
    const now = Date.now();

    // 1. Check GET /status first to confirm hotel time and whether day has ended
    const status = await this.api.getStatus();
    if (status.raw?.status_code === 410 && !this.sawRunningDay) {
      // Previous day already finished; wait for user to start the new day on the portal
      throw new Error('Previous hotel day already finished (HTTP 410). Waiting for new day to start...');
    }

    this.state.lastHotelTime = status.hotelTime;
    this.state.dayStatus = status.statusText;
    if (!status.dayFinished) {
      this.sawRunningDay = true;
    }

    if (status.dayFinished) {
      if (status.raw?.status_code !== 410) {
        try {
          await this.refreshRoomsIfNeeded(now, true);
          await this.eventService.pollAndProcessEvents(this.state, this.cachedRooms);
          await this.guestMessageService.processPendingReplies(this.state, status.hotelTime);
        } catch (err) {
          if ((err as { statusCode?: number }).statusCode !== 410) throw err;
        }
      }
      this.persistence.save(this.state);
      return { stop: true };
    }

    try {
      // 2. Refresh GET /rooms initially or periodically (every 15s)
      await this.refreshRoomsIfNeeded(now, this.cachedRooms.length === 0);

      // 3. Refresh GET /bookings initially, on hotel hour boundary, or every 60s
      const currentHour = status.hotelTime.split(':')[0] ?? null;
      const hourChanged = currentHour !== null && currentHour !== this.lastSeenHotelHour;
      if (this.lastBookingsRefreshAt === 0 || hourChanged || now - this.lastBookingsRefreshAt >= 60_000) {
        const bookingsReport = await this.api.getBookings();
        this.bookingService.reconcileBookingsReport(
          this.state,
          bookingsReport.bookings,
          bookingsReport.hotelTime,
        );
        this.lastBookingsRefreshAt = now;
        this.lastSeenHotelHour = currentHour;
      }

      // 4. Poll and process all unseen events in strict chronological order
      const batch = await this.eventService.pollAndProcessEvents(this.state, this.cachedRooms);
      const hotelTime = batch.hotelTime || status.hotelTime;

      // 4b. If a newly arrived guest wasn't in our booking ledger yet, refresh GET /bookings once before assigning
      if (batch.needsBookingsRefresh) {
        const bookingsReport = await this.api.getBookings();
        this.bookingService.reconcileBookingsReport(
          this.state,
          bookingsReport.bookings,
          bookingsReport.hotelTime,
        );
        this.lastBookingsRefreshAt = now;
      }

      // 5. Refresh rooms if events changed room availability/state
      if (batch.refreshRoomsNeeded || now - this.lastRoomsRefreshAt >= 15_000) {
        await this.refreshRoomsIfNeeded(now, true);
      }

      // 6. Process any human-intervention commands from file
      await this.processOperatorActionFile(hotelTime);

      // 7. Reconcile room-driven maintenance & housekeeping states
      this.maintenanceService.reconcileWithRooms(this.state, this.cachedRooms, hotelTime);
      this.housekeepingService.reconcileWithRooms(this.state, this.cachedRooms, hotelTime);

      // 8. Evaluate SLA deadlines and expire finished room blocks
      const { expiredBlocksCount } = this.deadlineMonitor.evaluate(this.state, hotelTime);

      // 9. Execute domain work in priority order:
      //    a) Guest messages (safety 30m, standard 120m)
      await this.guestMessageService.processPendingReplies(this.state, hotelTime);

      //    b) Urgent & queued repairs (2h response, 1 repair person)
      await this.maintenanceService.scheduleRepairs(this.state, this.cachedRooms, hotelTime);

      //    c) Room assignments for waiting/arrived guests (30m wait limit) & mandatory relocations
      if (batch.triggerAllocation || expiredBlocksCount > 0 || this.hasWaitingGuests(hotelTime)) {
        await this.bookingService.allocateWaitingGuests(this.state, this.cachedRooms, hotelTime);
      }

      //    d) Housekeeping (4h limit, 2 cleaners)
      await this.housekeepingService.scheduleCleaning(this.state, this.cachedRooms, hotelTime);

      // 10. Persist state safely after every cycle
      this.persistence.save(this.state);

      // 11. Periodic human-readable dashboard log every 30s or whenever events arrived
      if (batch.eventsProcessed > 0 || now - this.lastSummaryPrintedAt >= 30_000) {
        this.printStatusSummary('LIVE');
        this.lastSummaryPrintedAt = now;
      }

      return { stop: false };
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 410 && this.sawRunningDay) {
        this.state.dayStatus = 'finished';
        this.persistence.save(this.state);
        return { stop: true };
      }
      throw err;
    }
  }

  private async refreshRoomsIfNeeded(now: number, force: boolean): Promise<void> {
    if (!force && now - this.lastRoomsRefreshAt < 15_000) {
      return;
    }
    const res = await this.api.getRooms();
    this.cachedRooms = res.rooms;
    this.lastRoomsRefreshAt = now;
    this.state.lastHotelTime = res.hotelTime;
  }

  private hasWaitingGuests(hotelTime: string): boolean {
    return Object.values(this.state.bookings).some((b) => {
      if (b.cancelled || b.checkedOut || b.assignedRoom !== null) return false;
      if (b.status === 'arrived' || b.status === 'waiting' || b.status === 'pending_room') return true;
      if ((b.status === 'expected' || b.status === 'confirmed') && b.arrivalTime) {
        const mins = diffHotelMinutes(b.arrivalTime, hotelTime);
        return mins !== null && mins >= 4 && mins <= 28;
      }
      return false;
    });
  }

  printStatusSummary(mode: 'LIVE' | 'FINAL'): void {
    const bookings = Object.values(this.state.bookings);
    const waiting = bookings.filter(
      (b) => !b.cancelled && !b.checkedOut && b.assignedRoom === null && (b.status === 'arrived' || b.status === 'waiting'),
    ).length;
    const checkedIn = bookings.filter((b) => b.checkedIn && !b.checkedOut && !b.cancelled).length;
    const activeClean = Object.keys(this.state.activeCleaningJobs);
    const dirtyWaiting = Object.keys(this.state.dirtyRoomsSince).filter((r) => !this.state.activeCleaningJobs[r]);
    const activeRepair = Object.keys(this.state.activeRepairJobs);
    const brokenWaiting = Object.keys(this.state.brokenRoomsSince).filter((r) => !this.state.activeRepairJobs[r]);
    const pendingMsgs = Object.values(this.state.messages).filter((m) => m.status === 'pending').length;
    const needsHumanNotices = Object.values(this.state.notices).filter((n) => n.status === 'needs_human');

    console.log(
      `--- [${mode} SUMMARY @ ${this.state.lastHotelTime ?? '??:??'}] cursor=${this.state.lastEventCursor} | checkedIn=${checkedIn} waiting=${waiting} | cleaning=${activeClean.join(',') || 'none'} (queued:${dirtyWaiting.length}) | repair=${activeRepair.join(',') || 'none'} (queued:${brokenWaiting.length}) | pendingMsgs=${pendingMsgs} | humanNotices=${needsHumanNotices.length} ---`,
    );
    if (needsHumanNotices.length > 0) {
      for (const n of needsHumanNotices) {
        console.log(`  [ACTION NEEDED] notice=${n.noticeId} deadline=${n.deadlineHotelTime ?? 'none'} -> "${n.text}"`);
      }
    }
  }

  async executeOperatorCommand(cmd: OperatorFileCommand): Promise<void> {
    const hotelTime = this.state.lastHotelTime ?? '06:00';
    switch (cmd.action) {
      case 'ack_notice': {
        if (cmd.notice_id && this.state.notices[cmd.notice_id]) {
          this.state.notices[cmd.notice_id].status = 'acknowledged';
          this.logger.info({
            action: 'operator_ack_notice',
            hotelTime,
            outcome: 'SUCCESS',
            details: { noticeId: cmd.notice_id },
          });
        }
        break;
      }
      case 'block': {
        if (cmd.room) {
          this.state.blockedRooms[String(cmd.room)] = {
            reason: cmd.reason ?? 'Operator manual block',
            untilHotelTime: null,
          };
          this.logger.info({
            action: 'operator_block_room',
            room: cmd.room,
            hotelTime,
            outcome: 'SUCCESS',
          });
        }
        break;
      }
      case 'unblock': {
        if (cmd.room) {
          delete this.state.blockedRooms[String(cmd.room)];
          this.logger.info({
            action: 'operator_unblock_room',
            room: cmd.room,
            hotelTime,
            outcome: 'SUCCESS',
          });
        }
        break;
      }
      case 'assign': {
        if (cmd.booking_id && cmd.room) {
          await this.api.assignRoom({ booking_id: cmd.booking_id, room: cmd.room });
          if (this.state.bookings[cmd.booking_id]) {
            this.state.bookings[cmd.booking_id].assignedRoom = cmd.room;
            this.state.bookings[cmd.booking_id].status = 'checked_in';
            this.state.bookings[cmd.booking_id].checkedIn = true;
            this.state.bookings[cmd.booking_id].waitDeadlineHotelTime = null;
          }
          this.logger.info({
            action: 'operator_assign_room',
            bookingId: cmd.booking_id,
            room: cmd.room,
            hotelTime,
            outcome: 'SUCCESS',
          });
        }
        break;
      }
      case 'clean': {
        if (cmd.room) {
          await this.api.cleanRoom({ room: cmd.room });
          this.state.activeCleaningJobs[String(cmd.room)] = {
            room: cmd.room,
            startedAtHotelTime: hotelTime,
            expectedFinishHotelTime: null,
          };
          this.logger.info({
            action: 'operator_clean_room',
            room: cmd.room,
            hotelTime,
            outcome: 'SUCCESS',
          });
        }
        break;
      }
      case 'repair': {
        if (cmd.room) {
          await this.api.repairRoom({ room: cmd.room });
          this.state.activeRepairJobs[String(cmd.room)] = {
            room: cmd.room,
            startedAtHotelTime: hotelTime,
            expectedFinishHotelTime: null,
          };
          this.logger.info({
            action: 'operator_repair_room',
            room: cmd.room,
            hotelTime,
            outcome: 'SUCCESS',
          });
        }
        break;
      }
      case 'reply': {
        if (cmd.message_id && cmd.text) {
          const validTopics = (cmd.topics ?? ['question']).filter((t): t is AllowedTopic =>
            (ALLOWED_TOPICS as readonly string[]).includes(t),
          );
          await this.api.replyMessage({
            message_id: cmd.message_id,
            text: cmd.text,
            topics: validTopics.length > 0 ? validTopics : ['question'],
            escalate: Boolean(cmd.escalate),
          });
          this.state.repliedMessageIds.push(cmd.message_id);
          if (this.state.messages[cmd.message_id]) {
            this.state.messages[cmd.message_id].status = 'replied';
          }
          this.logger.info({
            action: 'operator_reply_message',
            hotelTime,
            outcome: 'SUCCESS',
            details: { messageId: cmd.message_id },
          });
        }
        break;
      }
    }
  }

  private async processOperatorActionFile(hotelTime: string): Promise<void> {
    const filePath = this.options.operatorActionFile;
    if (!fs.existsSync(filePath)) return;

    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) return;
      const parsed = JSON.parse(raw) as OperatorFileCommand[];
      if (!Array.isArray(parsed) || parsed.length === 0) return;

      for (let i = 0; i < parsed.length; i++) {
        const cmd = parsed[i];
        const cmdKey = cmd.id ?? `${i}:${JSON.stringify(cmd)}`;
        if (this.processedOperatorCmdIds.has(cmdKey)) continue;
        this.processedOperatorCmdIds.add(cmdKey);
        await this.executeOperatorCommand(cmd);
      }

      // Clear processed file back to [] so operator doesn't accidentally re-trigger
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, '[]\n', 'utf8');
    } catch (err) {
      this.logger.error({
        action: 'operator_action_file_error',
        hotelTime,
        outcome: 'FAILED',
        error: (err as Error).message,
      });
    }
  }

  private setupInteractiveCli(): void {
    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    console.log(
      'Operator CLI ready. Commands: help | status | notices | ack <noticeId> | block <room> [reason] | unblock <room> | assign <bookingId> <room> | clean <room> | repair <room>',
    );
    this.rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        await this.handleCliLine(trimmed);
      } catch (err) {
        console.error(`CLI command error: ${(err as Error).message}`);
      }
    });
  }

  private async handleCliLine(line: string): Promise<void> {
    const [cmd, ...rest] = line.split(/\s+/);
    switch (cmd.toLowerCase()) {
      case 'help':
        console.log(
          'Commands: status | notices | ack <noticeId> | block <room> [reason] | unblock <room> | assign <bookingId> <room> | clean <room> | repair <room> | reply <msgId>|<escalate>|<topics>|<text>',
        );
        break;
      case 'status':
        this.printStatusSummary('LIVE');
        break;
      case 'notices':
        for (const n of Object.values(this.state.notices)) {
          console.log(`[${n.status}] ${n.noticeId} (due=${n.deadlineHotelTime ?? 'none'}): ${n.text}`);
        }
        break;
      case 'ack':
        if (rest[0]) await this.executeOperatorCommand({ action: 'ack_notice', notice_id: rest[0] });
        break;
      case 'block':
        if (rest[0]) {
          await this.executeOperatorCommand({
            action: 'block',
            room: Number(rest[0]),
            reason: rest.slice(1).join(' ') || 'Operator CLI block',
          });
        }
        break;
      case 'unblock':
        if (rest[0]) await this.executeOperatorCommand({ action: 'unblock', room: Number(rest[0]) });
        break;
      case 'assign':
        if (rest[0] && rest[1]) {
          await this.executeOperatorCommand({
            action: 'assign',
            booking_id: rest[0],
            room: Number(rest[1]),
          });
        }
        break;
      case 'clean':
        if (rest[0]) await this.executeOperatorCommand({ action: 'clean', room: Number(rest[0]) });
        break;
      case 'repair':
        if (rest[0]) await this.executeOperatorCommand({ action: 'repair', room: Number(rest[0]) });
        break;
      case 'reply': {
        const rawArgs = line.slice(cmd.length).trim();
        const [messageId, escStr, topicsStr, text] = rawArgs.split('|').map((s) => s.trim());
        if (messageId && text) {
          await this.executeOperatorCommand({
            action: 'reply',
            message_id: messageId,
            escalate: escStr === 'true',
            topics: (topicsStr ? topicsStr.split(',') : ['question']) as AllowedTopic[],
            text,
          });
        }
        break;
      }
      default:
        console.log(`Unknown command "${cmd}". Type "help" for available commands.`);
    }
  }

  private closeCli(): void {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }
}
