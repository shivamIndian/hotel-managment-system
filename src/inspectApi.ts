import { loadConfig } from './config/env.js';
import { HttpHotelApiClient } from './api/hotelApi.js';
import { Logger } from './utils/logger.js';

/**
 * Read-only API inspection utility.
 * Run `npm run inspect-api` after setting HOTEL_API_KEY in .env to inspect
 * the exact JSON responses from GET /status, /rooms, /bookings, and /events.
 */
async function main(): Promise<void> {
  const config = loadConfig({ requireApiKey: true });
  const logger = new Logger({ secretsToRedact: [config.hotelApiKey] });
  const api = new HttpHotelApiClient(
    {
      baseUrl: config.hotelApiBaseUrl,
      apiKey: config.hotelApiKey,
      timeoutMs: config.requestTimeoutMs,
      maxRequestsPerSecond: config.maxRequestsPerSecond,
    },
    logger,
  );

  console.log(`Inspecting read-only GET endpoints at ${config.hotelApiBaseUrl}...\n`);
  const snapshot = await api.getRawSnapshot();

  console.log('=== GET /status ===');
  console.log(JSON.stringify(snapshot.status, null, 2));

  console.log('\n=== GET /rooms ===');
  console.log(JSON.stringify(snapshot.rooms, null, 2));

  console.log('\n=== GET /bookings ===');
  console.log(JSON.stringify(snapshot.bookings, null, 2));

  console.log('\n=== GET /events?after=0 ===');
  console.log(JSON.stringify(snapshot.events, null, 2));
}

main().catch((err) => {
  console.error(`API inspection failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
