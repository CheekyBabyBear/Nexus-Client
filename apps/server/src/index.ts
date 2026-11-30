import { createPool, migrate } from './db.js';
import { buildApp } from './app.js';
import { config } from './config.js';

const db = createPool();
if (process.env.MIGRATE_ON_START !== 'false') await migrate(db);
const server = await buildApp({ db });
const port = await server.listen();
console.log(`NEXUS server listening on :${port}`);

const shutdown = async () => { await server.close(); await db.end(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
void config;
