import { buildApp } from './app';
import { env } from './config/env';
import { pool } from './db';
import { logger } from './config/logger';

const server = buildApp().listen(env.PORT, () => logger.info(`api listening on ${env.PORT}`));
// Graceful shutdown
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => server.close(async () => { await pool.end(); process.exit(0); }));
}
