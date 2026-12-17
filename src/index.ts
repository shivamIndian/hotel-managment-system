import { loadConfig } from './config/env.js';
import { HttpHotelApiClient } from './api/hotelApi.js';
import { HotelEngine } from './engine/hotelEngine.js';
import { Logger } from './utils/logger.js';
import { StatePersistence } from './utils/persistence.js';

async function main(): Promise<void> {
  const config = loadConfig({ requireApiKey: true });
  const logger = new Logger({
    logDir: config.logDir,
    secretsToRedact: [config.hotelApiKey],
  });
  const persistence = new StatePersistence(config.stateFilePath);

  const api = new HttpHotelApiClient(
    {
      baseUrl: config.hotelApiBaseUrl,
      apiKey: config.hotelApiKey,
      timeoutMs: config.requestTimeoutMs,
      maxRequestsPerSecond: config.maxRequestsPerSecond,
      dryRun: config.dryRun,
    },
    logger,
  );

  const engine = new HotelEngine(api, persistence, logger, {
    pollIntervalMs: config.pollIntervalMs,
    operatorActionFile: config.operatorActionFile,
    enableInteractiveCli: true,
  });

  const handleShutdown = (signal: string) => {
    logger.warn({
      action: 'signal_received',
      hotelTime: engine.getState().lastHotelTime,
      outcome: 'INFO',
      details: { signal },
    });
    engine.stop();
  };

  process.on('SIGINT', () => handleShutdown('SIGINT'));
  process.on('SIGTERM', () => handleShutdown('SIGTERM'));

  await engine.runUntilDayFinished();
}

main().catch((err) => {
  console.error(`Fatal error in Autonomous Hotel Management System: ${(err as Error).message}`);
  process.exitCode = 1;
});
