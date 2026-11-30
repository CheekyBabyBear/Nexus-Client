import { createPool, migrate } from './db.js';
const pool = createPool();
migrate(pool).then((d) => { console.log(d.length ? `Applied ${d.length} migration(s)` : 'Database up to date'); return pool.end(); })
  .catch((e) => { console.error(e); process.exit(1); });
