import axios, { AxiosError, AxiosInstance } from 'axios';
import {
  AssignRequest,
  AssignRequestSchema,
  CleanRequest,
  CleanRequestSchema,
  NormalizedBooking,
  NormalizedEventsPage,
  NormalizedRoom,
  NormalizedStatus,
  RepairRequest,
  RepairRequestSchema,
  ReplyRequest,
  ReplyRequestSchema,
  normalizeBookingsResponse,
  normalizeEventsResponse,
  normalizeRoomsResponse,
  normalizeStatusResponse,
} from './apiTypes.js';
import { RateLimiter, delay } from './rateLimiter.js';
import { Logger } from '../utils/logger.js';

export type PostOutcomeKind = 'success' | 'definite_rejected' | 'rate_limited' | 'uncertain';

export class ApiCallError extends Error {
  readonly statusCode: number | null;
  readonly outcomeKind: PostOutcomeKind;
  readonly responseBody: unknown;

  constructor(
    message: string,
    options: {
      statusCode?: number | null;
      outcomeKind: PostOutcomeKind;
      responseBody?: unknown;
    },
  ) {
    super(message);
    this.name = 'ApiCallError';
    this.statusCode = options.statusCode ?? null;
    this.outcomeKind = options.outcomeKind;
    this.responseBody = options.responseBody;
  }
}

export interface HotelApiConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxRequestsPerSecond: number;
  dryRun?: boolean;
}

export interface PostResult<T = Record<string, unknown>> {
  ok: true;
  hotelTime: string | null;
  data: T;
}

export interface HotelApiClient {
  getStatus(): Promise<NormalizedStatus>;
  getRooms(): Promise<{ hotelTime: string; rooms: NormalizedRoom[] }>;
  getBookings(): Promise<{ hotelTime: string; bookings: NormalizedBooking[] }>;
  getEvents(after: string | number): Promise<NormalizedEventsPage>;
  getRawSnapshot(): Promise<{
    status: unknown;
    rooms: unknown;
    bookings: unknown;
    events: unknown;
  }>;
  assignRoom(payload: AssignRequest): Promise<PostResult>;
  cleanRoom(payload: CleanRequest): Promise<PostResult>;
  repairRoom(payload: RepairRequest): Promise<PostResult>;
  replyMessage(payload: ReplyRequest): Promise<PostResult>;
}

export class HttpHotelApiClient implements HotelApiClient {
  private readonly http: AxiosInstance;
  private readonly rateLimiter: RateLimiter;
  private readonly logger: Logger;
  private readonly dryRun: boolean;
  private readonly loggedWarnings = new Set<string>();

  constructor(config: HotelApiConfig, logger: Logger) {
    this.logger = logger;
    this.dryRun = Boolean(config.dryRun);
    this.rateLimiter = new RateLimiter(config.maxRequestsPerSecond);
    this.http = axios.create({
      baseURL: config.baseUrl,
      timeout: config.timeoutMs,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
  }

  private emitSchemaWarnings(warnings: string[], context: string): void {
    for (const warning of warnings) {
      const key = `${context}:${warning}`;
      if (!this.loggedWarnings.has(key)) {
        this.loggedWarnings.add(key);
        this.logger.warn({
          action: `schema_check_${context}`,
          outcome: 'INFO',
          error: warning,
        });
      }
    }
  }

  private classifyAxiosError(err: unknown): ApiCallError {
    if (err instanceof ApiCallError) {
      return err;
    }

    if (axios.isAxiosError(err)) {
      const axiosErr = err as AxiosError;
      const status = axiosErr.response?.status ?? null;
      const body = axiosErr.response?.data;

      if (status === 429) {
        return new ApiCallError(`HTTP 429 rate limited: ${axiosErr.message}`, {
          statusCode: status,
          outcomeKind: 'rate_limited',
          responseBody: body,
        });
      }

      if (status !== null && status >= 400 && status < 500) {
        return new ApiCallError(
          `HTTP ${status} rejected: ${typeof body === 'string' ? body : JSON.stringify(body ?? axiosErr.message)}`,
          {
            statusCode: status,
            outcomeKind: 'definite_rejected',
            responseBody: body,
          },
        );
      }

      // Network timeout, connection reset, DNS failure, or 5xx: server may have processed the request.
      return new ApiCallError(
        `Uncertain API outcome (${status ?? axiosErr.code ?? 'NETWORK'}): ${axiosErr.message}`,
        {
          statusCode: status,
          outcomeKind: 'uncertain',
          responseBody: body,
        },
      );
    }

    return new ApiCallError(`Unexpected error: ${(err as Error).message}`, {
      statusCode: null,
      outcomeKind: 'uncertain',
    });
  }

  private async getWithRetry<T>(path: string, params?: Record<string, unknown>): Promise<T> {
    const maxAttempts = 3;
    let lastError: ApiCallError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.rateLimiter.schedule(() =>
          this.http.get<T>(path, { params }),
        );
        return res.data;
      } catch (err) {
        const classified = this.classifyAxiosError(err);
        lastError = classified;

        // Do not retry 4xx client errors other than 429
        if (classified.outcomeKind === 'definite_rejected') {
          throw classified;
        }

        if (attempt < maxAttempts) {
          const backoffMs = classified.outcomeKind === 'rate_limited' ? 1200 * attempt : 500 * attempt;
          await delay(backoffMs);
        }
      }
    }

    throw lastError ?? new ApiCallError(`GET ${path} failed`, { outcomeKind: 'uncertain' });
  }

  /**
   * Executes a POST request ONCE without blind retries when the outcome is uncertain.
   */
  private async postOnce(path: string, body: Record<string, unknown>): Promise<PostResult> {
    if (this.dryRun) {
      this.logger.info({
        action: `DRY_RUN POST ${path}`,
        outcome: 'SKIPPED',
        details: body,
      });
      return {
        ok: true,
        hotelTime: null,
        data: { dry_run: true, ...body },
      };
    }

    try {
      const res = await this.rateLimiter.schedule(() =>
        this.http.post<Record<string, unknown>>(path, body),
      );
      const data = res.data && typeof res.data === 'object' ? res.data : {};
      const hotelTime = typeof data.hotel_time === 'string' ? data.hotel_time : null;
      return {
        ok: true,
        hotelTime,
        data,
      };
    } catch (err) {
      throw this.classifyAxiosError(err);
    }
  }

  async getStatus(): Promise<NormalizedStatus> {
    try {
      const raw = await this.getWithRetry<unknown>('/status');
      const { data, warnings } = normalizeStatusResponse(raw);
      this.emitSchemaWarnings(warnings, 'status');
      return data;
    } catch (err) {
      if (err instanceof ApiCallError && err.statusCode === 410) {
        return {
          hotelTime: '22:00',
          dayFinished: true,
          statusText: 'finished',
          raw: { status_code: 410, error: err.message },
        };
      }
      throw err;
    }
  }

  async getRooms(): Promise<{ hotelTime: string; rooms: NormalizedRoom[] }> {
    const raw = await this.getWithRetry<unknown>('/rooms');
    const { hotelTime, rooms, warnings } = normalizeRoomsResponse(raw);
    this.emitSchemaWarnings(warnings, 'rooms');
    return { hotelTime, rooms };
  }

  async getBookings(): Promise<{ hotelTime: string; bookings: NormalizedBooking[] }> {
    const firstRaw = await this.getWithRetry<unknown>('/bookings');
    const first = normalizeBookingsResponse(firstRaw);
    this.emitSchemaWarnings(first.warnings, 'bookings');

    const allBookings = [...first.bookings];
    let latestHotelTime = first.hotelTime;

    if (first.pages > 1) {
      const totalPages = Math.min(first.pages, 20);
      for (let p = 2; p <= totalPages; p++) {
        const nextRaw = await this.getWithRetry<unknown>('/bookings', { page: p });
        const next = normalizeBookingsResponse(nextRaw);
        allBookings.push(...next.bookings);
        latestHotelTime = next.hotelTime || latestHotelTime;
      }
    }

    return { hotelTime: latestHotelTime, bookings: allBookings };
  }

  async getEvents(after: string | number): Promise<NormalizedEventsPage> {
    const raw = await this.getWithRetry<unknown>('/events', { after });
    const { data, warnings } = normalizeEventsResponse(raw);
    this.emitSchemaWarnings(warnings, 'events');
    return data;
  }

  async getRawSnapshot(): Promise<{
    status: unknown;
    rooms: unknown;
    bookings: unknown;
    events: unknown;
  }> {
    const [status, rooms, bookings, events] = await Promise.all([
      this.getWithRetry<unknown>('/status'),
      this.getWithRetry<unknown>('/rooms'),
      this.getWithRetry<unknown>('/bookings'),
      this.getWithRetry<unknown>('/events', { after: 0 }),
    ]);
    return { status, rooms, bookings, events };
  }

  async assignRoom(payload: AssignRequest): Promise<PostResult> {
    const valid = AssignRequestSchema.parse(payload);
    return this.postOnce('/assign', valid);
  }

  async cleanRoom(payload: CleanRequest): Promise<PostResult> {
    const valid = CleanRequestSchema.parse(payload);
    return this.postOnce('/clean', valid);
  }

  async repairRoom(payload: RepairRequest): Promise<PostResult> {
    const valid = RepairRequestSchema.parse(payload);
    return this.postOnce('/repair', valid);
  }

  async replyMessage(payload: ReplyRequest): Promise<PostResult> {
    const valid = ReplyRequestSchema.parse(payload);
    return this.postOnce('/reply', valid);
  }
}
