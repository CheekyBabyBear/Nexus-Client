import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from './config.js';

// Return timestamps as ISO strings consistently and bigints as numbers where safe.
pg.types.setTypeParser(20, (v) => Number(v));

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

export function createPool(url = config.databaseUrl): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max: 20 });
  pool.on('error', (err) => console.error('[db] idle client error', err));
  return pool;
}

/** Run fn inside a transaction. Retries on serialization failures/deadlocks. */
export async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      if ((err?.code === '40001' || err?.code === '40P01') && attempt < retries) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

export async function one<T = any>(q: Queryable, text: string, params: unknown[] = []): Promise<T | null> {
  const r = await q.query(text, params);
  return (r.rows[0] as T) ?? null;
}
export async function many<T = any>(q: Queryable, text: string, params: unknown[] = []): Promise<T[]> {
  const r = await q.query(text, params);
  return r.rows as T[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const migrationsDir = path.resolve(here, '..', 'migrations');

/** Apply pending SQL migrations in filename order, each in its own transaction. */
export async function migrate(pool: pg.Pool, log = console.log): Promise<string[]> {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const files = (await readdir(migrationsDir)).filter(f => f.endsWith('.sql')).sort();
  const applied = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
  const done: string[] = [];
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = await readFile(path.join(migrationsDir, f), 'utf8');
    await tx(pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(727274)'); // one migrator at a time
      const again = await c.query('SELECT 1 FROM schema_migrations WHERE name=$1', [f]);
      if (again.rowCount) return;
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
    }, 0);
    log(`[migrate] applied ${f}`);
    done.push(f);
  }
  return done;
}
