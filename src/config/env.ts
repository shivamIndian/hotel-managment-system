import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true });

const EnvSchema = z.object({
  HOTEL_API_KEY: z.string().optional().default(''),
  HOTEL_API_BASE_URL: z
    .string()
    .url()
    .default('https://ai-interview.azzurrohotels.com/api/hotel/v1'),
  POLL_INTERVAL_MS: z.coerce.number().int().min(500).max(30000).default(2000),
  MAX_REQUESTS_PER_SECOND: z.coerce.number().min(0.5).max(4.5).default(4),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  STATE_FILE_PATH: z.string().min(1).default('./data/hotel-state.json'),
  LOG_DIR: z.string().min(1).default('./logs'),
  OPERATOR_ACTION_FILE: z.string().min(1).default('./data/operator-actions.json'),
  DRY_RUN: z
    .string()
    .optional()
    .default('false')
    .transform((v) => v.toLowerCase() === 'true'),
});

export type AppConfig = Readonly<{
  hotelApiKey: string;
  hotelApiBaseUrl: string;
  pollIntervalMs: number;
  maxRequestsPerSecond: number;
  requestTimeoutMs: number;
  stateFilePath: string;
  logDir: string;
  operatorActionFile: string;
  dryRun: boolean;
}>;

export function loadConfig(options: { requireApiKey?: boolean } = {}): AppConfig {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const data = parsed.data;
  const apiKey = data.HOTEL_API_KEY.trim();

  if (options.requireApiKey !== false && (!apiKey || apiKey === 'your_api_key_here')) {
    throw new Error(
      'Missing HOTEL_API_KEY. Configure HOTEL_API_KEY in your .env file or environment before running.',
    );
  }

  return {
    hotelApiKey: apiKey,
    hotelApiBaseUrl: data.HOTEL_API_BASE_URL.replace(/\/+$/, ''),
    pollIntervalMs: data.POLL_INTERVAL_MS,
    maxRequestsPerSecond: data.MAX_REQUESTS_PER_SECOND,
    requestTimeoutMs: data.REQUEST_TIMEOUT_MS,
    stateFilePath: data.STATE_FILE_PATH,
    logDir: data.LOG_DIR,
    operatorActionFile: data.OPERATOR_ACTION_FILE,
    dryRun: data.DRY_RUN,
  };
}
