import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'ALERT';

export interface OperationLogContext {
  eventId?: string | number | null;
  action: string;
  bookingId?: string | number | null;
  room?: string | number | null;
  hotelTime?: string | null;
  outcome?: 'SUCCESS' | 'SKIPPED' | 'FAILED' | 'UNCERTAIN' | 'PENDING' | 'INFO';
  error?: string | null;
  details?: Record<string, unknown>;
}

export class Logger {
  private readonly logFilePath: string | null;
  private readonly secretsToRedact: string[];

  constructor(options: { logDir?: string; secretsToRedact?: string[]; filePrefix?: string } = {}) {
    this.secretsToRedact = (options.secretsToRedact ?? []).filter((s) => s.length >= 6);
    if (options.logDir) {
      fs.mkdirSync(options.logDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const prefix = options.filePrefix ?? 'hotel-ops';
      this.logFilePath = path.join(options.logDir, `${prefix}-${stamp}.jsonl`);
    } else {
      this.logFilePath = null;
    }
  }

  private redact(input: string): string {
    let out = input.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
    for (const secret of this.secretsToRedact) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }

  private sanitizeValue(val: unknown): unknown {
    if (typeof val === 'string') {
      return this.redact(val);
    }
    if (Array.isArray(val)) {
      return val.map((item) => this.sanitizeValue(item));
    }
    if (val && typeof val === 'object') {
      const cleaned: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
        if (/authorization|api_?key|token|secret|password/i.test(k)) {
          cleaned[k] = '[REDACTED]';
        } else {
          cleaned[k] = this.sanitizeValue(v);
        }
      }
      return cleaned;
    }
    return val;
  }

  log(level: LogLevel, ctx: OperationLogContext): void {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      hotelTime: ctx.hotelTime ?? '??:??',
      eventId: ctx.eventId ?? null,
      action: ctx.action,
      bookingId: ctx.bookingId ?? null,
      room: ctx.room ?? null,
      outcome: ctx.outcome ?? 'INFO',
      error: ctx.error ? this.redact(ctx.error) : null,
      details: ctx.details ? (this.sanitizeValue(ctx.details) as Record<string, unknown>) : undefined,
    };

    const parts = [
      `[${entry.hotelTime}]`,
      `[${level}]`,
      `action=${entry.action}`,
      `outcome=${entry.outcome}`,
    ];
    if (entry.eventId !== null) parts.push(`event=${entry.eventId}`);
    if (entry.bookingId !== null) parts.push(`booking=${entry.bookingId}`);
    if (entry.room !== null) parts.push(`room=${entry.room}`);
    if (entry.error) parts.push(`error="${entry.error}"`);
    if (entry.details && Object.keys(entry.details).length > 0) {
      parts.push(`details=${JSON.stringify(entry.details)}`);
    }

    const line = parts.join(' ');
    if (level === 'ERROR' || level === 'ALERT') {
      console.error(line);
    } else if (level === 'WARN') {
      console.warn(line);
    } else {
      console.log(line);
    }

    if (this.logFilePath) {
      try {
        fs.appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch (err) {
        console.error(`Failed to write log file: ${(err as Error).message}`);
      }
    }
  }

  info(ctx: OperationLogContext): void {
    this.log('INFO', ctx);
  }

  warn(ctx: OperationLogContext): void {
    this.log('WARN', ctx);
  }

  error(ctx: OperationLogContext): void {
    this.log('ERROR', ctx);
  }

  alert(ctx: OperationLogContext): void {
    this.log('ALERT', ctx);
  }
}
